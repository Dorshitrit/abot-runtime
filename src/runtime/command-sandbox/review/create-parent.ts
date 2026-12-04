import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/task.js";
import { capturedIdentity, type WorkspaceIdentity } from "../workspace/contracts.js";
import { isWithin, omissionForName } from "../workspace/policy.js";
import { verifyDirectory } from "./contracts.js";
import { createWindowsReviewDirectory } from "./windows-apply.js";

type Identity = Pick<WorkspaceIdentity, "device" | "inode" | "birthtimeNs">;
type CreateInput = {root: string; rootIdentity: Identity; parent: string; name: string};

/** Runs with cwd pinned to the verified parent handle by the directory authority worker. */
function createChild(input: CreateInput): Identity {
  const fs = require("node:fs") as typeof import("node:fs");
  const checkLocation = () => {
    const stat = fs.lstatSync(input.root, {bigint: true});
    if (!stat.isDirectory() || String(stat.dev) !== input.rootIdentity.device ||
        String(stat.ino) !== input.rootIdentity.inode || String(stat.birthtimeNs) !== input.rootIdentity.birthtimeNs ||
        fs.realpathSync.native(input.root) !== input.root || fs.realpathSync.native(".") !== input.parent ||
        fs.realpathSync.native(input.parent) !== input.parent) throw new Error("sandbox_review_source_changed");
    const named = fs.lstatSync(input.parent, {bigint: true});
    const held = fs.fstatSync(3, {bigint: true});
    if (!named.isDirectory() || named.dev !== held.dev || named.ino !== held.ino ||
        named.birthtimeNs !== held.birthtimeNs) throw new Error("sandbox_review_source_changed");
  };
  checkLocation();
  fs.mkdirSync(input.name, {mode: 0o700});
  const child = fs.openSync(input.name, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    checkLocation();
    const stat = fs.fstatSync(child, {bigint: true});
    const named = fs.lstatSync(input.name, {bigint: true});
    if (!named.isDirectory() || named.dev !== stat.dev || named.ino !== stat.ino || stat.ino <= 0n ||
        stat.dev !== fs.fstatSync(3, {bigint: true}).dev) throw new Error("sandbox_review_source_changed");
    fs.fsyncSync(3);
    return {device: String(stat.dev), inode: String(stat.ino), birthtimeNs: String(stat.birthtimeNs)};
  } finally { fs.closeSync(child); }
}

/** Create exactly one missing child. Existing names, including directories, are conflicts. */
export async function createReviewDirectory(root: string, rootIdentity: WorkspaceIdentity,
  parent: string, parentIdentity: WorkspaceIdentity, name: string, signal?: AbortSignal): Promise<WorkspaceIdentity> {
  if (!isAbsolute(root) || !isAbsolute(parent) || !isWithin(root, parent) || omissionForName(name))
    throw new Error("sandbox_review_path");
  signal?.throwIfAborted();
  await verifyDirectory(root, rootIdentity);
  await verifyDirectory(parent, parentIdentity);
  let created: Identity;
  if (process.platform === "win32") {
    created = await createWindowsReviewDirectory(root, rootIdentity, parent, parentIdentity, name, signal);
  } else {
    const held = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const stat = await held.stat({bigint: true});
      if (String(stat.dev) !== parentIdentity.device || String(stat.ino) !== parentIdentity.inode ||
          String(stat.birthtimeNs) !== parentIdentity.birthtimeNs) throw new Error("sandbox_review_source_changed");
      created = await runDirectoryAuthorityTask({directoryPath: parent, directoryFd: held.fd, task: createChild,
        input: {root, rootIdentity, parent, name}, signal});
    } finally { await held.close(); }
  }
  const path = join(parent, name);
  const stat = await lstat(path, {bigint: true});
  const identity = capturedIdentity(stat);
  if (!stat.isDirectory() || await realpath(path) !== path || identity.device !== created.device ||
      identity.inode !== created.inode || identity.birthtimeNs !== created.birthtimeNs)
    throw new Error("sandbox_review_source_changed");
  return identity;
}
