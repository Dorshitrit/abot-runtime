import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { commitDirectoryWrite, type DirectoryWriteInput } from "../../shared/directory-authority/commit-file.js";
import { removeDirectoryFile } from "../../shared/directory-authority/remove-file.js";
import { runDirectoryAuthorityTask } from "../../shared/directory-authority/task.js";
import { createReviewDirectory } from "../../runtime/command-sandbox/review/create-parent.js";
import { verifyDirectory, type Original } from "../../runtime/command-sandbox/review/contracts.js";
import { applyMacDocumentEdit } from "../../runtime/command-sandbox/review/mac-document-write.js";
import { inspectReviewMetadata, reviewExpectedVersion } from "../../runtime/command-sandbox/review/metadata.js";
import { commitWindowsReview, removeWindowsReviewedFile } from "../../runtime/command-sandbox/review/windows-apply.js";
import { capturedIdentity, type WorkspaceIdentity } from "../../runtime/command-sandbox/workspace/contracts.js";
import type { CheckpointFile } from "../../runtime/project-checkpoints/contracts.js";

export type RestoreTarget = {
  anchor: string;
  parent: WorkspaceIdentity;
  root: WorkspaceIdentity;
  expected: DirectoryWriteInput["expectedVersion"];
  original?: Original;
};

export function directoryBinding(identity: WorkspaceIdentity) {
  return [identity.device, identity.inode, identity.birthtimeNs];
}

export async function observeRestoreTarget(root: string, path: string, digest: string | null): Promise<RestoreTarget> {
  const absolute = join(root, path);
  const rootInfo = await lstat(root, {bigint: true});
  let anchor = dirname(absolute);
  async function existingDirectory(path: string) {
    return lstat(path, {bigint: true}).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
  }
  let parent = await existingDirectory(anchor);
  while (!parent && digest === null && anchor !== root) {
    anchor = dirname(anchor);
    parent = await existingDirectory(anchor);
  }
  if (!parent?.isDirectory() || !rootInfo.isDirectory() || parent.dev !== rootInfo.dev || await realpath(anchor) !== anchor)
    throw new Error("project_restore_parent_unavailable");
  const versions = { anchor, parent: capturedIdentity(parent), root: capturedIdentity(rootInfo) };
  if (digest === null) return { ...versions, expected: { kind: "absent" } };
  const info = await lstat(absolute, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.dev !== parent.dev || (info.mode & 0o7000n) !== 0n)
    throw new Error("project_restore_target_unavailable");
  const original = { ...capturedIdentity(info), sha256: digest };
  return { ...versions, original, expected: reviewExpectedVersion(original) };
}

export async function commitRestoreTarget(root: string, file: CheckpointFile, target: RestoreTarget,
  created: Map<string, WorkspaceIdentity>, assertWorkFolderCurrent?: () => Promise<void>) {
  const directory = dirname(join(root, file.path));
  await verifyDirectory(root, target.root);
  await verifyDirectory(target.anchor, target.parent);
  let parentPath = target.anchor;
  let parent = target.parent;
  for (const name of relative(target.anchor, directory).split(sep).filter(Boolean)) {
    const child = join(parentPath, name);
    parent = await createReviewDirectory(root, target.root, parentPath, parent, name);
    created.set(child, parent);
    parentPath = child;
  }
  await verifyDirectory(directory, parent);
  if (process.platform === "darwin" && assertWorkFolderCurrent && target.original && file.kind === "file") {
    // TextEdit files require the guarded document writer to clone and verify their attributes.
    const after = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(Buffer.from(file.bytes, "base64"));
    const edit = {path: file.path, parent, original: target.original, after};
    const metadata = await inspectReviewMetadata(root, edit);
    if (metadata === "mac-document")
      return applyMacDocumentEdit({sourceRoot: root, rootIdentity: target.root}, edit, target.original, after, assertWorkFolderCurrent);
    if (metadata) throw new Error("project_restore_metadata_unavailable");
  }
  const input: DirectoryWriteInput = {
    relativePath: basename(file.path), content: file.kind === "file" ? file.bytes : "", contentEncoding: "base64",
    privateTemporary: true, createExecutable: file.kind === "file" && Boolean(file.mode & 0o111),
    reviewLocation: { sourceRoot: root, rootIdentity: target.root, directory }, expectedVersion: target.expected,
    ...(target.expected.kind === "file" && file.kind === "file" ? { reviewMetadata: "preserve" } : {}),
  };
  if (process.platform === "win32") {
    if (file.kind === "missing") return removeWindowsReviewedFile(directory, parent, input);
    return commitWindowsReview(directory, parent, input);
  }
  const held = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const identity = capturedIdentity(await held.stat({ bigint: true }));
    if (JSON.stringify(directoryBinding(identity)) !== JSON.stringify(directoryBinding(parent)))
      throw new Error("project_restore_parent_changed");
    const authority = { directoryPath: directory, directoryFd: held.fd };
    if (file.kind === "missing") {
      await runDirectoryAuthorityTask({ ...authority, task: commitDirectoryWrite, input: { ...input, reviewMetadata: "inspect" } });
      await runDirectoryAuthorityTask({ ...authority, task: removeDirectoryFile, input });
      return;
    }
    await runDirectoryAuthorityTask({ ...authority, task: commitDirectoryWrite, input });
  } finally { await held.close(); }
}
