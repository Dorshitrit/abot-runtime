import { constants, fstatSync, lstatSync, realpathSync } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { digest } from "../../runtime/command-sandbox/review/contracts.js";
import { workspaceLimits } from "../../runtime/command-sandbox/workspace/contracts.js";

const changed = () => new Error("sandbox_reveal_file_changed");

export async function sandboxFileDigest(fd: FileHandle, size: bigint): Promise<string> {
  if (size < 0n || size > BigInt(workspaceLimits.fileBytes)) throw changed();
  const bytes = Buffer.alloc(Number(size) + 1);
  let offset = 0;
  while (offset < bytes.length) {
    const {bytesRead} = await fd.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) break;
    offset += bytesRead;
  }
  if (offset !== Number(size)) throw changed();
  return digest(bytes.subarray(0, offset));
}

export async function withSandboxFileBytes<T>(path: string, matches: (sha: string) => boolean,
  action: (assertCurrent: () => void) => Promise<T>, assertRoot?: () => void) {
  assertRoot?.();
  if (await realpath(path) !== path) throw changed();
  const before = await lstat(path, {bigint: true});
  if (!before.isFile() || before.ino <= 0n || before.nlink !== 1n || before.size > BigInt(workspaceLimits.fileBytes)) throw changed();
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const same = (stat: typeof before) => stat.isFile() && stat.nlink === 1n && stat.dev === before.dev &&
      stat.ino === before.ino && stat.birthtimeNs === before.birthtimeNs && stat.ctimeNs === before.ctimeNs &&
      stat.mtimeNs === before.mtimeNs && stat.size === before.size;
    const assertCurrent = () => {
      assertRoot?.();
      if (realpathSync(path) !== path || !same(lstatSync(path, {bigint: true})) || !same(fstatSync(fd.fd, {bigint: true}))) throw changed();
    };
    assertCurrent();
    if (!matches(await sandboxFileDigest(fd, before.size))) throw changed();
    assertCurrent();
    return await action(assertCurrent);
  } finally { await fd.close(); }
}
