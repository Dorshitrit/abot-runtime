import type { DirectoryWriteInput } from "./commit-file.js";

/** Self-contained authority task. Its working directory is the held parent. */
export function removeDirectoryFile(input: DirectoryWriteInput): void {
  const fs = require("node:fs") as typeof import("node:fs");
  const crypto = require("node:crypto") as typeof import("node:crypto");
  const location = input.reviewLocation;
  const expected = input.expectedVersion;
  const name = input.relativePath;
  if (!location || expected.kind !== "file" || name.includes("/") || name.includes("\\") || !name || name === "." || name === "..")
    throw new Error("project_restore_invalid_removal");
  const assertLocation = () => {
    const root = fs.lstatSync(location.sourceRoot, {bigint: true});
    if (!root.isDirectory() || String(root.dev) !== location.rootIdentity.device || String(root.ino) !== location.rootIdentity.inode ||
        String(root.birthtimeNs) !== location.rootIdentity.birthtimeNs || fs.realpathSync.native(".") !== location.directory ||
        fs.realpathSync.native(location.directory) !== location.directory || fs.realpathSync.native(location.sourceRoot) !== location.sourceRoot)
      throw new Error("project_restore_target_changed");
  };
  const assertTarget = (info: import("node:fs").BigIntStats) => {
    if (!info.isFile() || info.nlink !== 1n || String(info.dev) !== expected.device || String(info.ino) !== expected.inode ||
        Number(info.size) !== expected.size || expected.size > 1_048_576 || String(info.ctimeNs) !== expected.changedNs ||
        String(info.mtimeNs) !== expected.modifiedNs || Number(info.mode & 0o7777n) !== expected.mode)
      throw new Error("project_restore_target_changed");
  };
  assertLocation();
  const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    assertTarget(fs.fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(expected.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!count) throw new Error("project_restore_target_changed");
      offset += count;
    }
    if (crypto.createHash("sha256").update(bytes).digest("hex") !== expected.digest) throw new Error("project_restore_target_changed");
    assertLocation();
    assertTarget(fs.lstatSync(name, { bigint: true }));
    fs.unlinkSync(name);
  } finally { fs.closeSync(fd); }
}
