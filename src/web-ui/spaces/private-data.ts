import { randomUUID } from "node:crypto";
import { lstat, open, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { withFileLock } from "../../runtime/adapters/long-term-memory/file-lock.js";
import { ensurePrivateRuntimeDirectory } from "../../runtime/local-host/private-directory.js";
import { replacePreparedSessionFile } from "../../sessions/prepared-session-replacement.js";
import { syncSessionDirectory } from "../../sessions/durable-session-commit.js";
import { serializeClientStateTransaction } from "../client-state/transaction-order.js";
import { SpaceError } from "./space-model.js";

type Decode<T> = (value: unknown) => value is T;

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** All names are supplied by the store using IDs obtained from validated records. */
export class PrivateSpaceFiles {
  readonly directory: string;
  constructor(rootDir: string) {
    this.directory = resolve(rootDir, ".runtime", "web-ui", "spaces");
  }

  async read<T>(name: string, decode: Decode<T>, initial: () => T): Promise<T> {
    await ensurePrivateRuntimeDirectory(this.directory);
    const path = join(this.directory, name);
    try {
      const file = await lstat(path);
      if (!file.isFile() || file.nlink !== 1) {
        throw new SpaceError(500, "Space storage is invalid. The existing file was preserved.");
      }
      const value: unknown = JSON.parse(await readFile(path, "utf8"));
      if (!decode(value)) throw new SpaceError(500, "Invalid Space data. The existing file was preserved.");
      return value;
    } catch (error) {
      if (isMissingFile(error)) return initial();
      throw error;
    }
  }

  async save(name: string, contents: string): Promise<void> {
    const path = join(this.directory, name);
    const temp = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temp, "wx", 0o600);
      try { await file.writeFile(contents); await file.sync(); }
      finally { await file.close(); }
      await replacePreparedSessionFile(temp, path);
      await syncSessionDirectory(this.directory);
    } finally { await rm(temp, { force: true }); }
  }

  async update<T, R>(name: string, decode: Decode<T>, initial: () => T,
    operation: (record: T) => R | Promise<R>): Promise<R> {
    await ensurePrivateRuntimeDirectory(this.directory);
    const lock = join(this.directory, name + ".lock");
    return serializeClientStateTransaction(lock, () => withFileLock(lock, async () => {
      const record = await this.read(name, decode, initial);
      const before = JSON.stringify(record);
      const result = await operation(record);
      const after = JSON.stringify(record);
      if (before !== after) await this.save(name, after);
      return result;
    }));
  }
}
