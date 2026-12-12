import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { basename, join } from "node:path";
import { commitDirectoryWrite, type DirectoryWriteInput } from "../../../shared/directory-authority/commit-file.js";
import { removeDirectoryFile } from "../../../shared/directory-authority/remove-file.js";
import { DirectoryAuthorityError } from "../../../shared/directory-authority/errors.js";
import { fileStatVersion } from "../../../shared/file-stat-version.js";
import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/task.js";
import { capturedIdentity } from "../workspace/contracts.js";
import { checkProjectSourceRoot } from "../workspace/policy.js";
import { downloadOnlyReason, parentPath, renameDestination, verifyDirectory, type Proposal, type ReviewedFile } from "./contracts.js";
import { applyMacDocumentEdit } from "./mac-document-write.js";
import { inspectReviewMetadata, reviewExpectedVersion } from "./metadata.js";
import { commitWindowsReview, removeWindowsReviewedFile } from "./windows-apply.js";

/** Every target and expected version comes from the immutable proposal reviewed on this host. */
export async function applyReviewedFile(proposal: Proposal, file: ReviewedFile, starting: (version?: string) => Promise<void>, signal?: AbortSignal) {
  if (renameDestination(proposal, file) || downloadOnlyReason(file, proposal) || !file.parent || (file.after === null && !file.original)) throw new Error("sandbox_review_download_only");
  checkProjectSourceRoot(proposal.sourceRoot, proposal);
  await verifyDirectory(proposal.sourceRoot, proposal.rootIdentity);
  const directory = parentPath(proposal.sourceRoot, file);
  await verifyDirectory(directory, file.parent);
  const target = await lstat(join(proposal.sourceRoot, file.path), {bigint: true}).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  const old = file.original;
  if (old ? !target?.isFile() || target.nlink !== 1n || String(target.dev) !== old.device ||
      String(target.ino) !== old.inode || String(target.birthtimeNs) !== old.birthtimeNs ||
      String(target.mtimeNs) !== old.mtimeNs || String(target.ctimeNs) !== old.ctimeNs || Number(target.size) !== old.size
    : target !== null) throw new Error("sandbox_review_target_changed");
  const metadata = await inspectReviewMetadata(proposal.sourceRoot, file, signal);
  if (metadata === "mac-document" && old && file.after !== null) {
    return applyMacDocumentEdit(proposal, file, old, file.after, starting, signal);
  }
  if (metadata === "protected") throw new DirectoryAuthorityError("sandbox_review_metadata", "sandbox_review_metadata");
  if (metadata) throw new Error("sandbox_review_metadata");
  const input: DirectoryWriteInput = {relativePath: basename(file.path), content: file.after ?? "", privateTemporary: true,
    reviewLocation: {sourceRoot: proposal.sourceRoot, directory, rootIdentity: proposal.rootIdentity},
    expectedVersion: old ? reviewExpectedVersion(old) : {kind: "absent"},
    ...(old ? {reviewMetadata: "preserve" as const} : {})};
  if (process.platform === "win32") {
    await starting(target ? fileStatVersion(target) : undefined);
    if (file.after === null) return removeWindowsReviewedFile(directory, file.parent, input, signal);
    return commitWindowsReview(directory, file.parent, input, signal);
  }
  const fd = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    const held = capturedIdentity(await fd.stat({bigint: true}));
    if (held.inode !== file.parent.inode || held.device !== file.parent.device || held.birthtimeNs !== file.parent.birthtimeNs)
      throw new Error("sandbox_review_source_changed");
    await starting(target ? fileStatVersion(target) : undefined);
    const task = file.after === null ? removeDirectoryFile : commitDirectoryWrite;
    await runDirectoryAuthorityTask({directoryPath: directory, directoryFd: fd.fd, task, input, signal});
  } finally { await fd.close(); }
}
