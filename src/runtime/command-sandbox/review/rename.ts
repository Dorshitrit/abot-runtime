import { constants, type BigIntStats } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileStatVersion } from "../../../shared/file-stat-version.js";
import { relativeName } from "../bridge/changes.js";
import { checkProjectSourceRoot } from "../workspace/policy.js";
import { appliesRemovals, digest, executableBitAgrees, parentPath, verifyDirectory, type Original, type Proposal, type ReviewedFile } from "./contracts.js";
import { inspectReviewMetadata } from "./metadata.js";
import { renamePosixReviewedFile } from "./rename-posix.js";
import { renameWindowsReviewedFile } from "./windows-apply.js";

/** Raised only when no native move was submitted or the filesystem confirmed its refusal. */
export class SandboxRenameNotCommittedError extends Error {
  constructor(cause?: unknown) { super(cause instanceof Error ? cause.message : "sandbox_review_rename_refused", {cause}); }
}

function assertOriginal(stat: BigIntStats | null, old: Original): asserts stat is BigIntStats {
  if (!stat?.isFile() || stat.nlink !== 1n || String(stat.dev) !== old.device || String(stat.ino) !== old.inode ||
      String(stat.birthtimeNs) !== old.birthtimeNs || String(stat.mtimeNs) !== old.mtimeNs || String(stat.ctimeNs) !== old.ctimeNs ||
      Number(stat.mode & 0o7777n) !== old.mode || Number(stat.size) !== old.size || old.size > 1_048_576)
    throw new Error("sandbox_review_target_changed");
}

async function verifyContents(path: string, original: Original) {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    assertOriginal(await handle.stat({bigint: true}), original);
    const bytes = Buffer.alloc(original.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("sandbox_review_target_changed");
      offset += bytesRead;
    }
    if (digest(bytes) !== original.sha256) throw new Error("sandbox_review_target_changed");
    assertOriginal(await handle.stat({bigint: true}), original);
  } finally { await handle.close(); }
}

/** Commit a host-observed move of an unchanged staged file with one filesystem rename. */
export async function applyReviewedRename(proposal: Proposal, source: ReviewedFile, destination: ReviewedFile,
  starting: (sourceVersion: string, destinationVersion?: string) => Promise<void>, signal?: AbortSignal) {
  const root = proposal.sourceRoot, original = source.original;
  if (!relativeName(source.path) || !relativeName(destination.path) || !source.parent || !destination.parent || !original || source.ignored || destination.ignored || !appliesRemovals(proposal) ||
      source.after !== null || destination.renamedFrom !== source.path || destination.after === null || source.before !== destination.after ||
      !executableBitAgrees(proposal, destination.executable, original) || source.path === destination.path)
    throw new Error("sandbox_review_download_only");
  checkProjectSourceRoot(root, proposal);
  const sourceDirectory = parentPath(root, source), destinationDirectory = parentPath(root, destination);
  const sourcePath = join(root, source.path), destinationPath = join(root, destination.path);
  const sourceName = basename(source.path), destinationName = basename(destination.path);
  const sourceParent = source.parent, destinationParent = destination.parent;
  const verifyNames = async () => {
    signal?.throwIfAborted();
    await Promise.all([verifyDirectory(root, proposal.rootIdentity), verifyDirectory(sourceDirectory, sourceParent),
      verifyDirectory(destinationDirectory, destinationParent)]);
    const [from, to] = await Promise.all([lstat(sourcePath, {bigint: true}), lstat(destinationPath, {bigint: true}).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    })]);
    assertOriginal(from, original);
    if (destination.original) {
      assertOriginal(to, destination.original);
      return { from: fileStatVersion(from), to: fileStatVersion(to), alias: false };
    }
    if (!to) return { from: fileStatVersion(from), to: undefined, alias: false };
    const sameSpelling = sourceName.normalize("NFC").toLowerCase() === destinationName.normalize("NFC").toLowerCase();
    if (sourceDirectory !== destinationDirectory || !sameSpelling) throw new Error("sandbox_review_target_changed");
    assertOriginal(to, original);
    const entries = await readdir(sourceDirectory);
    if (!entries.includes(sourceName) || entries.includes(destinationName)) throw new Error("sandbox_review_target_changed");
    return { from: fileStatVersion(from), to: undefined, alias: true };
  };
  const observed = await verifyNames();
  const targets = destination.original ? [source, destination] : [source];
  for (const target of targets) {
    if (await inspectReviewMetadata(root, target, signal)) throw new Error("sandbox_review_metadata");
    await verifyContents(join(root, target.path), target.original!);
  }
  const confirm = async () => {
    try {
      await starting(observed.from, observed.to);
      const current = await verifyNames();
      if (current.alias !== observed.alias) throw new Error("sandbox_review_target_changed");
    } catch (cause) { throw new SandboxRenameNotCommittedError(cause); }
  };
  if (process.platform === "win32") {
    await confirm();
    if (!await renameWindowsReviewedFile(proposal, source, destination, signal)) throw new SandboxRenameNotCommittedError();
    return;
  }
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const from = await open(sourceDirectory, flags);
  try {
    const to = await open(destinationDirectory, flags);
    try {
      for (const [handle, expected] of [[from, sourceParent], [to, destinationParent]] as const) {
        const info = await handle.stat({bigint: true});
        if (String(info.dev) !== expected.device || String(info.ino) !== expected.inode ||
            String(info.birthtimeNs) !== expected.birthtimeNs) throw new Error("sandbox_review_source_changed");
      }
      const committed = await renamePosixReviewedFile(from.fd, to.fd, sourceName, destinationName,
        !destination.original && !observed.alias, confirm, signal);
      if (!committed) throw new SandboxRenameNotCommittedError();
    } finally { await to.close(); }
  } finally { await from.close(); }
}
