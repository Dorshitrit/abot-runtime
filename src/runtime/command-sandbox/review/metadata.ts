import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { commitDirectoryWrite, type DirectoryWriteInput } from "../../../shared/directory-authority/commit-file.js";
import { DirectoryAuthorityError } from "../../../shared/directory-authority/errors.js";
import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/task.js";
import { capturedIdentity, sameWorkspaceIdentity, type WorkspaceIdentity } from "../workspace/contracts.js";
import { parentPath, verifyDirectory, type Original, type ReviewedFile } from "./contracts.js";
import { inspectMacDocumentEncoding } from "./mac-document-attributes.js";
import { inspectMacDocumentTracking } from "./mac-document-tracking.js";
import { requirePrivateStagingParent } from "./mac-document-write.js";

export function reviewExpectedVersion(old: Original): DirectoryWriteInput["expectedVersion"] {
  return {kind: "file", device: old.device, inode: old.inode, size: old.size, mode: old.mode,
    modifiedNs: old.mtimeNs, changedNs: old.ctimeNs, digest: old.sha256};
}

type Inspection = "mac-document" | "protected" | "directory-changed" | "unverified" | "document-unverified" | undefined;

/** Check the read-only part of document writeback. Only a stable, reviewed source can be shown as patch-only. */
async function inspectDocument(directory: string, parent: FileHandle, parentIdentity: WorkspaceIdentity, name: string,
  original: Original, signal?: AbortSignal): Promise<Inspection> {
  const path = join(directory, name);
  await verifyDirectory(directory, parentIdentity);
  const source = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const bound = async () => {
      await verifyDirectory(directory, parentIdentity);
      const [held, named] = await Promise.all([source.stat({bigint: true}), lstat(path, {bigint: true})]);
      return [held, named].every(stat => stat.isFile() && stat.nlink === 1n && sameWorkspaceIdentity(capturedIdentity(stat), original));
    };
    if (!await bound()) return "unverified";
    let state: Inspection = "mac-document";
    try {
      await requirePrivateStagingParent(directory, parent, signal);
      await inspectMacDocumentEncoding(source, signal);
      await inspectMacDocumentTracking(source, path, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof DirectoryAuthorityError) || error.code !== "sandbox_review_metadata") return "document-unverified";
      state = "protected";
    }
    return await bound() ? state : "unverified";
  } finally { await source.close(); }
}

/** Inspection never stages a file. The review UI additionally checks the parent, declared encoding, and document tracking. */
export async function inspectReviewMetadata(root: string,
  file: Pick<ReviewedFile, "path" | "parent" | "original" | "after" | "removed" | "renamedFrom">, signal?: AbortSignal,
  purpose: "apply" | "review" = "apply"): Promise<Inspection> {
  signal?.throwIfAborted();
  if (!file.original || process.platform === "win32") return;
  if (!file.parent) return "directory-changed";
  const directory = parentPath(root, file);
  const documentEdit = process.platform === "darwin" && file.after !== null && !file.removed && !file.renamedFrom;
  try {
    const fd = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = await fd.stat({bigint: true});
      if (String(held.dev) !== file.parent.device || String(held.ino) !== file.parent.inode || String(held.birthtimeNs) !== file.parent.birthtimeNs)
        return "directory-changed";
      try {
        await runDirectoryAuthorityTask({directoryPath: directory, directoryFd: fd.fd, task: commitDirectoryWrite, signal,
          input: {relativePath: basename(file.path), content: "", reviewMetadata: "inspect", ...(documentEdit ? {inspectMacDocument: true} : {}), expectedVersion: reviewExpectedVersion(file.original)}});
      } catch (error) {
        if (!(error instanceof DirectoryAuthorityError) || error.code !== "sandbox_review_mac_document") throw error;
        return purpose === "review" ? await inspectDocument(directory, fd, file.parent, basename(file.path), file.original, signal) : "mac-document";
      }
    } finally { await fd.close(); }
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof DirectoryAuthorityError && error.code === "sandbox_review_metadata_protected") return "protected";
    return "unverified";
  }
}

export const protectedMetadataReason = "File metadata or permissions could not be preserved";

export async function reviewMetadataReason(root: string, file: ReviewedFile): Promise<string | undefined> {
  const state = await inspectReviewMetadata(root, file, undefined, "review");
  if (state === "protected") return protectedMetadataReason;
  if (state === "directory-changed") return "Source directory changed";
  if (state === "unverified") return "Extended file attributes, access permissions or unverifiable source metadata";
}
