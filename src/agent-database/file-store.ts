import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { TableError, type DatabaseSnapshot, type SnapshotStore } from "./contracts.js";
import { notesContext } from "./notes.js";
import { decodeSnapshot } from "./snapshot.js";

export interface FileStoreOptions {
  runtimeDirectory: string;
  environmentId: string;
  withLock<T>(path: string, operation: () => Promise<T>): Promise<T>;
}

const cleanupReserve = 256 * 1024;
function enforceSize(bytes: number, limit: number) {
  if (bytes > limit) throw new TableError("storage_limit", "The database is full. Clear space in Trash before saving.", 413);
}

async function load(file: string, limit: number): Promise<DatabaseSnapshot> {
  const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!handle) return { version: 1, tables: [], receipts: [] };
  try {
    enforceSize((await handle.stat()).size, limit);
    return decodeSnapshot(await handle.readFile());
  } finally {
    await handle.close();
  }
}

export async function replaceDatabaseFile(file: string, content: string) {
  const temporary = file + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Access settings and data changes share this environment's exclusive lock. */
export function databaseScope(options: FileStoreOptions) {
  if (!options.environmentId.trim() || !options.runtimeDirectory.trim()) throw new Error("Missing database scope");
  const directory = join(options.runtimeDirectory, "agent-database");
  const key = createHash("sha256").update(options.environmentId).digest("hex");
  const file = join(directory, key + ".json");
  return {
    file, accessFile: join(directory, key + ".access.json"),
    async exclusive<T>(operation: () => Promise<T>) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      return options.withLock(file + ".lock", operation);
    },
  };
}

const defaultMaxBytes = 64 * 1024 * 1024;

export interface TableContext {
  names: string[];
  agentNotes: ReturnType<typeof notesContext>;
}

/** Request-local projection. All writers atomically replace the snapshot under this lock. */
export function createContextReader(options: FileStoreOptions, checkAccess: () => Promise<void>) {
  const { file, exclusive } = databaseScope(options);
  let cache: (TableContext & { version: string }) | undefined;
  return (limit: number) => exclusive<TableContext>(async () => {
    await checkAccess();
    const info = await stat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) {
      cache = undefined;
      return { names: [], agentNotes: notesContext() };
    }
    const version = [info.ino, info.ctimeNs, info.mtimeNs, info.size, limit].join("/");
    if (version !== cache?.version) {
      const snapshot = await load(file, defaultMaxBytes);
      const names = snapshot.tables.filter(table => !table.deletedAt).slice(0, limit).map(table => table.name);
      cache = { version, names, agentNotes: notesContext(snapshot) };
    }
    return { names: [...cache.names], agentNotes: structuredClone(cache.agentNotes) };
  });
}

export function createFileStore(
  options: FileStoreOptions, maxBytes = defaultMaxBytes, checkAccess?: () => Promise<void>,
): SnapshotStore {
  const { file, exclusive } = databaseScope(options);
  return {
    read() {
      if (!checkAccess) return load(file, maxBytes);
      return exclusive(async () => {
        await checkAccess();
        return load(file, maxBytes);
      });
    },
    async transaction(apply) {
      return exclusive(async () => {
        await checkAccess?.();
        const snapshot = await load(file, maxBytes);
        const { result, changed, cleanup } = apply(snapshot);
        if (!changed) return result;
        const content = JSON.stringify(snapshot);
        enforceSize(Buffer.byteLength(content), cleanup ? maxBytes : maxBytes - cleanupReserve);
        await replaceDatabaseFile(file, content);
        return result;
      });
    },
  };
}
