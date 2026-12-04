import { constants } from "node:fs";
import { lstat, open, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { assertPrivateRuntimeAccess } from "../../runtime/local-host/private-access.js";
import { ensurePrivateRuntimeDirectory } from "../../runtime/local-host/private-directory.js";
import { withFileLock } from "../../runtime/adapters/long-term-memory/file-lock.js";
import { authorityError, type AuthorityRecord } from "./contracts.js";
import { readAuthorityRecord } from "./record-validation.js";

const unavailable = () => authorityError("remote_authority_store_unavailable");
function isMissing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }

export function createAuthorityStore(runtimeDir: string) {
  const directory = join(runtimeDir, "remote-authority");
  const path = join(directory, "identity.json");

  async function assertDirectory(): Promise<void> {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw unavailable();
    await assertPrivateRuntimeAccess(directory, stat, "remote_authority_store_unavailable");
  }

  async function read(): Promise<AuthorityRecord | undefined> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      await assertDirectory();
      const initial = await lstat(path);
      if (!initial.isFile() || initial.isSymbolicLink() || initial.nlink !== 1) throw unavailable();
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== initial.dev || stat.ino !== initial.ino || stat.size > 16_384)
        throw unavailable();
      await assertPrivateRuntimeAccess(path, stat, "remote_authority_store_unavailable");
      return readAuthorityRecord(JSON.parse(await handle.readFile("utf8")));
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw unavailable();
    } finally { await handle?.close(); }
  }

  async function write(record: AuthorityRecord): Promise<void> {
    await assertDirectory();
    const serialized = JSON.stringify(readAuthorityRecord(record));
    if (Buffer.byteLength(serialized) > 16_384) throw unavailable();
    const temporary = join(directory, `.${randomUUID()}.tmp`);
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(serialized, "utf8");
      await handle.sync();
      await handle.close();
      await assertPrivateRuntimeAccess(temporary, await lstat(temporary), "remote_authority_store_unavailable");
      await rename(temporary, path);
      if (process.platform !== "win32") {
        const parent = await open(directory, "r");
        try { await parent.sync(); } finally { await parent.close(); }
      }
    } finally {
      await handle.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }

  async function change<T>(operation: (record: AuthorityRecord | undefined) => { record: AuthorityRecord; result: T }, create = false): Promise<T> {
    try {
      if (create) await ensurePrivateRuntimeDirectory(directory);
      else await assertDirectory();
      return await withFileLock(join(directory, "authority.lock"), async () => {
        const previous = await read();
        const next = operation(previous);
        await write(next.record);
        return next.result;
      });
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("remote_authority_")) throw error;
      if (isMissing(error)) throw authorityError("remote_authority_unpaired");
      throw unavailable();
    }
  }
  return { read, change };
}

export type AuthorityStore = ReturnType<typeof createAuthorityStore>;
