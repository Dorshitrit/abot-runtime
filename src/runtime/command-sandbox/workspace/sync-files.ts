import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/task.js";
import { relativeName, type DirectoryChanges, type GuestChange } from "../bridge/changes.js";
import { verifyDirectory } from "../review/contracts.js";
import { withReviewIgnore } from "../review/ignore.js";
import { renamePosixReviewedFile } from "../review/rename-posix.js";
import { capturedIdentity, sameWorkspaceIdentity, type WorkspaceBaseline, type WorkspaceIdentity } from "./contracts.js";
import { checkpointWorkFolderChanges, type WorkFolderWriteback } from "./work-folder-checkpoint.js";
import { checkProjectSourceRoot, isWithin } from "./policy.js";
import { syncDirectories } from "./sync-directories.js";
import { syncWindowsFile } from "./windows-sync.js";

type FileOperation = {
  parent: string; name: string; existing: boolean; after: string | null; executable: boolean;
  expected?: WorkspaceIdentity & {sha256: string}; renamed?: boolean;
};

// The directory worker starts in the pinned parent. A file name can never select another folder.
// Edit the file itself so the OS retains the document's normal attributes.
function syncChild(input: FileOperation) {
  const fs = require("node:fs") as typeof import("node:fs");
  const held = fs.fstatSync(3, {bigint: true});
  const cwd = fs.statSync(".", {bigint: true});
  if (held.dev !== cwd.dev || held.ino !== cwd.ino || fs.realpathSync.native(".") !== input.parent)
    throw new Error("sandbox_sync_parent_changed");
  const {name, after, existing, expected} = input;
  function checkOriginal(info: import("node:fs").BigIntStats) {
    if (!expected) return;
    if (!info.isFile() || info.nlink !== 1n || String(info.dev) !== expected.device || String(info.ino) !== expected.inode ||
        String(info.birthtimeNs) !== expected.birthtimeNs || String(info.mtimeNs) !== expected.mtimeNs ||
        (!input.renamed && String(info.ctimeNs) !== expected.ctimeNs) || Number(info.size) !== expected.size ||
        Number(info.mode & 0o777n) !== expected.mode) throw new Error("sandbox_sync_publication_changed");
  }
  if (existing) {
    const file = fs.lstatSync(name);
    if (!file.isFile() || file.nlink !== 1) throw new Error("sandbox_sync_link");
  }
  if (after === null) {
    if (!existing) throw new Error("sandbox_sync_unknown_file");
    if (expected) checkOriginal(fs.lstatSync(name, {bigint: true}));
    fs.unlinkSync(name);
    return true;
  }
  const {O_WRONLY, O_RDWR, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_EXCL} = fs.constants;
  const fd = fs.openSync(name, (expected ? O_RDWR : O_WRONLY) | O_NOFOLLOW | O_NONBLOCK | (existing ? 0 : O_CREAT | O_EXCL),
    input.executable ? 0o700 : 0o600);
  try {
    const file = fs.fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1) throw new Error("sandbox_sync_link");
    if (expected) {
      checkOriginal(fs.fstatSync(fd, {bigint: true}));
      const data = Buffer.alloc(expected.size);
      if (fs.readSync(fd, data, 0, data.length, 0) !== data.length ||
          require("node:crypto").createHash("sha256").update(data).digest("hex") !== expected.sha256)
        throw new Error("sandbox_sync_publication_changed");
      checkOriginal(fs.lstatSync(name, {bigint: true}));
    }
    fs.writeFileSync(fd, after);
    fs.ftruncateSync(fd, Buffer.byteLength(after));
    if (existing && input.executable !== Boolean(file.mode & 0o111))
      fs.fchmodSync(fd, (file.mode & 0o666) | (input.executable ? 0o100 : 0));
  } finally { fs.closeSync(fd); }
  return true;
}

// Use the pinned directory's native rename. Only a second spelling of the same
// entry can use non-exclusive rename on a case-insensitive volume.
async function renameCase(fd: number, parent: string, identity: WorkspaceIdentity, from: string, to: string, signal: AbortSignal,
  expected?: WorkspaceIdentity) {
  const destination = join(parent, to);
  const exclusive = await lstat(destination).then(() => false, error => {
    if (error.code !== "ENOENT") throw error;
    return true;
  });
  const confirm = async () => {
    await verifyDirectory(parent, identity);
    const file = await lstat(join(parent, from), {bigint: true});
    if (!file.isFile() || file.nlink !== 1n) throw new Error("sandbox_sync_link");
    if (expected && !sameWorkspaceIdentity(capturedIdentity(file), expected)) throw new Error("sandbox_sync_publication_changed");
    if (exclusive) return;
    const target = await lstat(destination, {bigint: true});
    const names = await readdir(parent);
    if (file.dev !== target.dev || file.ino !== target.ino || !names.includes(from) || names.includes(to))
      throw new Error("sandbox_review_path");
  };
  if (!await renamePosixReviewedFile(fd, fd, from, to, exclusive, confirm, signal))
    throw new Error("sandbox_sync_rename");
}

async function syncFile(root: string, baseline: WorkspaceBaseline, change: GuestChange,
  created: Map<string, WorkspaceIdentity>, signal: AbortSignal, renameFrom?: string) {
  const dir = dirname(change.path);
  const relative = dir === "." ? "" : dir;
  const identity = baseline.directories.get(relative) ?? created.get(relative);
  if (!identity) throw new Error("sandbox_sync_parent_missing");
  const parent = join(root, relative);
  await verifyDirectory(root, baseline.rootIdentity);
  await verifyDirectory(parent, identity);
  const source = renameFrom ?? change.path;
  const original = baseline.files.get(source);
  const existing = original !== undefined;
  let guard: FileOperation["expected"];
  if (original && baseline.trustedAgentWorkRoot === root) {
    const {text: _text, ...expected} = original;
    guard = expected;
  }
  const renameOnly = renameFrom && original && original.text === change.after &&
    (process.platform === "win32" || Boolean(original.mode & 0o111) === change.executable);
  if (process.platform === "win32")
    return syncWindowsFile(root, baseline.rootIdentity, source, identity, renameOnly ? null : change.after,
      existing, signal, renameFrom ? basename(change.path) : undefined, guard);
  const directory = await open(parent, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const stat = await directory.stat({bigint: true});
    if (String(stat.dev) !== identity.device || String(stat.ino) !== identity.inode) throw new Error("sandbox_sync_parent_changed");
    if (renameFrom) {
      await renameCase(directory.fd, parent, identity, basename(renameFrom), basename(change.path), signal, guard);
      if (renameOnly) return;
    }
    const input = {parent, name: basename(change.path), existing, after: change.after, executable: change.executable,
      expected: guard, renamed: Boolean(renameFrom)};
    await runDirectoryAuthorityTask({directoryPath: parent, directoryFd: directory.fd, task: syncChild, input, signal});
  } finally { await directory.close(); }
}

const key = (path: string) => path.normalize("NFC").toLowerCase();

/** Apply only the command's changes. Finish destinations before removing any sources. */
export async function syncWorkspace(root: string, baseline: WorkspaceBaseline, files: readonly GuestChange[],
  directories: DirectoryChanges | undefined, scratch: string, signal: AbortSignal, workFolder?: WorkFolderWriteback) {
  checkProjectSourceRoot(root, baseline);
  await verifyDirectory(root, baseline.rootIdentity);
  const applied = new Set<string>();
  const omitted = new Set(Array.from(baseline.omittedPaths ?? [], key));
  // A folder containing excluded host files cannot be removed. Catch this before moving its visible siblings.
  for (const dir of directories?.removed ?? []) {
    if (Array.from(omitted).some(path => path.startsWith(key(dir) + "/"))) throw new Error("sandbox_sync_directory_not_empty");
  }
  const known = new Map([...baseline.files.keys(), ...baseline.directories.keys()].map(path => [key(path), path]));
  const caseMoves = new Map<string, string>();
  return withReviewIgnore(root, scratch, root === baseline.trustedAgentWorkRoot, async allowed => {
    const parents = new Set(directories?.created);
    const created = new Map<string, WorkspaceIdentity>();
    for (const {path, after, renamedFrom} of files) {
      signal.throwIfAborted();
      const name = key(path);
      if (!relativeName(path) || baseline.directories.has(path)) throw new Error("sandbox_review_path");
      const previous = known.get(name);
      if (previous !== undefined && previous !== path) {
        if (renamedFrom !== previous || after === null || !baseline.files.has(previous) || baseline.files.has(path) ||
            dirname(path) !== dirname(previous) || caseMoves.has(previous) ||
            !files.some(file => file.path === previous && file.after === null && !file.removed))
          throw new Error("sandbox_review_path");
        caseMoves.set(previous, path);
      } else known.set(name, path);
      if (omitted.has(name) || baseline.protectedPaths?.some(dir => isWithin(key(dir), key(join(root, path)))))
        throw new Error("sandbox_review_omitted_path");
      if (after === null && !baseline.files.has(path)) throw new Error("sandbox_sync_unknown_file");
      if (!await allowed(path)) throw new Error("sandbox_sync_ignored");
      const parent = dirname(path);
      if (parent !== "." && !baseline.directories.has(parent)) parents.add(parent);
    }
    if (baseline.trustedAgentWorkRoot === root && !workFolder) throw new Error("sandbox_sync_checkpoint_unavailable");
    if (workFolder) await checkpointWorkFolderChanges(workFolder, baseline, files, signal);
    const addedDirectories = parents.size > 0 &&
      await syncDirectories(root, baseline, {created: [...parents], removed: []}, allowed, signal, created);
    for (const file of [...files].sort((a, b) => Number(a.after === null) - Number(b.after === null))) {
      signal.throwIfAborted();
      // A native rename already consumed the source. Unlinking its old spelling can delete the destination.
      if (!caseMoves.has(file.path)) {
        const from = file.renamedFrom;
        await syncFile(root, baseline, file, created, signal, from && caseMoves.get(from) === file.path ? from : undefined);
      }
      applied.add(file.path);
    }
    const removedDirectories = !!directories?.removed.length &&
      await syncDirectories(root, baseline, {created: [], removed: directories.removed}, allowed, signal, created);
    return {appliedPaths: applied, directoriesChanged: addedDirectories || removedDirectories};
  }, signal);
}
