import { open } from "node:fs/promises";
import { TableError } from "./contracts.js";
import { databaseScope, replaceDatabaseFile, type FileStoreOptions } from "./file-store.js";
import { expectRevision, fields } from "./validation.js";

export type TableAccess = Readonly<{ enabled: boolean; revision: number }>;

function accessRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function invalidSetting() {
  return new TableError("table_access_invalid", "The table access setting is unreadable. Agent access is blocked.", 503);
}

/** Discovery reads only the small settings file. A missing setting never grants access. */
export async function readTableAccess(options: FileStoreOptions): Promise<TableAccess> {
  const { accessFile } = databaseScope(options);
  const handle = await open(accessFile, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return { enabled: false, revision: 0 };
  try {
    if ((await handle.stat()).size > 1024) throw invalidSetting();
    const stored = new TextDecoder("utf-8", { fatal: true }).decode(await handle.readFile());
    const { enabled, revision } = fields(JSON.parse(stored), ["enabled", "revision"]);
    if (typeof enabled !== "boolean" || !accessRevision(revision) || revision === 0) throw invalidSetting();
    return { enabled, revision };
  } catch {
    throw invalidSetting();
  } finally {
    await handle.close();
  }
}

export function changeTableAccess(options: FileStoreOptions, raw: unknown): Promise<TableAccess> {
  const { enabled, expectedRevision } = fields(raw, ["enabled", "expectedRevision"]);
  if (typeof enabled !== "boolean" || !accessRevision(expectedRevision)) {
    throw new TableError("invalid_table_access_change", "Supply the selected access state and its current revision.");
  }
  const { accessFile, exclusive } = databaseScope(options);
  return exclusive(async () => {
    const current = await readTableAccess(options);
    expectRevision(expectedRevision, current.revision);
    if (enabled === current.enabled) return current;
    const next = { enabled, revision: current.revision + 1 };
    if (!accessRevision(next.revision)) throw invalidSetting();
    await replaceDatabaseFile(accessFile, JSON.stringify(next));
    return next;
  });
}

/** Invoked inside the same lock used by changeTableAccess, including before receipt replay. */
export async function requireTableAccess(options: FileStoreOptions, expectedRevision: number) {
  const current = await readTableAccess(options);
  if (!current.enabled || current.revision !== expectedRevision) {
    throw new TableError("table_access_revoked", "Agent access to tables is disabled or has changed.", 403);
  }
}
