import { constants } from "node:fs";
import { chmod, lstat, open, readdir, realpath, rmdir, statfs, unlink, type FileHandle } from "node:fs/promises";
import { dirname, normalize } from "node:path";
import { boundedScratch } from "./preflight.js";
import { linuxSandboxError } from "./plan.js";

// Linux O_PATH can open an owned directory even after the payload removes all
// its permissions. O_NOFOLLOW keeps the descriptor on the directory itself.
const openPath = 0x200000 | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const prefix = (handle: FileHandle) => "/proc/self/fd/" + handle.fd;
const entryPath = (parent: FileHandle, name: Buffer) => Buffer.concat([Buffer.from(prefix(parent) + "/"), name]);

async function enter(handle: FileHandle): Promise<Buffer[]> {
  const path = prefix(handle);
  await chmod(path, 0o700);
  return readdir(path, { encoding: "buffer" });
}

/** Caller owns this exact directory and has already confirmed namespace quiescence. */
export async function disposeLinuxPrivateTree(directory: string): Promise<void> {
  const uid = process.getuid?.();
  const scratch = "/run/abot-sandbox/" + uid + "/";
  if (process.platform !== "linux" || !uid || !directory.startsWith(scratch) ||
      directory === scratch || normalize(directory) !== directory || dirname(directory) !== await realpath(dirname(directory))) {
    throw linuxSandboxError("cleanup_untrusted_directory");
  }
  const root = await lstat(directory).catch(error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  });
  if (!root) return;
  if (!root.isDirectory() || root.uid !== uid || !boundedScratch(await statfs(directory, { bigint: true }))) {
    throw linuxSandboxError("cleanup_untrusted_directory");
  }
  let current = await open(directory, openPath);
  try {
    const frames: Array<{ pending: Buffer[]; name?: Buffer }> = [{ pending: await enter(current) }];
    while (frames.length) {
      const frame = frames[frames.length - 1];
      const name = frame.pending.pop();
      if (name) {
        const path = entryPath(current, name);
        try { await unlink(path); continue; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EISDIR") throw error; }
        const child = await open(path, openPath);
        await current.close();
        current = child;
        frames.push({ pending: await enter(current), name });
      } else {
        frames.pop();
        if (!frame.name) break;
        const parent = await open(prefix(current) + "/..", openPath);
        await current.close();
        current = parent;
        await rmdir(entryPath(current, frame.name));
      }
    }
  } finally { await current.close(); }
  await rmdir(directory);
}
