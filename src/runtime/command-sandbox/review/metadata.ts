import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import { commitDirectoryWrite, type DirectoryWriteInput } from "../../../shared/directory-authority/commit-file.js";
import { runDirectoryAuthorityTask } from "../../../shared/directory-authority/task.js";
import { parentPath, type Original, type ReviewedFile } from "./contracts.js";

export function reviewExpectedVersion(old: Original): DirectoryWriteInput["expectedVersion"] {
  return {kind: "file", device: old.device, inode: old.inode, size: old.size, mode: old.mode,
    modifiedNs: old.mtimeNs, changedNs: old.ctimeNs, digest: old.sha256};
}

/** Use the same observer as publication. Inspection never creates a staging file or reads attribute values. */
export async function reviewMetadataReason(root: string, file: ReviewedFile): Promise<string | undefined> {
  if (!file.original || process.platform === "win32") return;
  if (!file.parent) return "Source directory changed";
  const directory = parentPath(root, file);
  try {
    const fd = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      const held = await fd.stat({bigint: true});
      if (String(held.dev) !== file.parent.device || String(held.ino) !== file.parent.inode || String(held.birthtimeNs) !== file.parent.birthtimeNs)
        return "Source directory changed";
      await runDirectoryAuthorityTask({directoryPath: directory, directoryFd: fd.fd, task: commitDirectoryWrite,
        input: {relativePath: basename(file.path), content: "", reviewMetadata: "inspect", expectedVersion: reviewExpectedVersion(file.original)}});
    } finally { await fd.close(); }
  } catch { return "Extended file attributes, access permissions or unverifiable source metadata"; }
}
