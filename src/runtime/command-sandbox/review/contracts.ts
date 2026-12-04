import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix } from "node:path";
import { relativeName } from "../bridge/changes.js";
import { capturedIdentity, workspaceLimits, type WorkspaceBaseline, type WorkspaceIdentity } from "../workspace/contracts.js";
import { checkProjectSourceRoot, isWithin, protectedWorkspaceText } from "../workspace/policy.js";

export type ReviewChange = Readonly<{path: string; before: string | null; after: string | null; executable: boolean}>;
export type Original = WorkspaceIdentity & { sha256: string };
type DirectoryAnchor = { relative: string; identity: WorkspaceIdentity };
export type ReviewedFile = ReviewChange & { original: Original | null; parent: WorkspaceIdentity | null; ancestor?: DirectoryAnchor; ignored?: true };
export type Proposal = {
  version: 1; nonce: string; createdAt: string; sourceRoot: string; rootIdentity: WorkspaceIdentity;
  automatic?: true; ignoreFingerprint?: string; trustedAgentWorkRoot?: string; selectedProject?: WorkspaceBaseline["selectedProject"]; files: ReviewedFile[];
};
export type FileStatus = "pending" | "applying" | "applied" | "patch-only";
export const maxProposalBytes = 24 * 1024 * 1024;
export const digest = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");

export async function verifyDirectory(path: string, expected: WorkspaceIdentity) {
  const stat = await lstat(path, { bigint: true });
  const actual = capturedIdentity(stat);
  if (!stat.isDirectory() || await realpath(path) !== path || expected.inode === "0" ||
      actual.device !== expected.device || actual.inode !== expected.inode || actual.birthtimeNs !== expected.birthtimeNs)
    throw new Error("sandbox_review_source_changed");
}

export function validateReviewedFiles(root: string, baseline: WorkspaceBaseline, changes: readonly ReviewChange[]): ReviewedFile[] {
  checkProjectSourceRoot(root, baseline);
  if (!isAbsolute(root) || changes.length < 1 || changes.length > 128) throw new Error("sandbox_review_input");
  const seen = new Set<string>();
  const keyOf = (path: string) => path.normalize("NFC").toLowerCase();
  const existing = new Set([...baseline.files.keys(), ...baseline.directories.keys()].map(keyOf));
  const omitted = new Set(Array.from(baseline.omittedPaths ?? [], keyOf));
  let bytes = 0;
  return changes.map(change => {
    if (!relativeName(change.path) || typeof change.executable !== "boolean") throw new Error("sandbox_review_path");
    const key = change.path.normalize("NFC").toLowerCase();
    if (seen.has(key) || baseline.directories.has(change.path) ||
        (existing.has(key) && !baseline.files.has(change.path)) ||
        baseline.protectedPaths?.some(path => isWithin(keyOf(path), keyOf(join(root, change.path))))) throw new Error("sandbox_review_path");
    const parts = change.path.split("/");
    for (let i = 1; i <= parts.length; ++i) {
      const prefix = parts.slice(0, i).join("/");
      if (omitted.has(keyOf(prefix))) throw new Error("sandbox_review_omitted_path");
      if (i < parts.length && existing.has(keyOf(prefix)) && !baseline.directories.has(prefix))
        throw new Error("sandbox_review_path");
    }
    seen.add(key);
    for (const value of [change.before, change.after]) {
      if (value === null) continue;
      if (typeof value !== "string" || Buffer.byteLength(value) > workspaceLimits.fileBytes ||
          Buffer.from(value).toString("utf8") !== value || value.includes("\0") || protectedWorkspaceText(value))
        throw new Error("sandbox_review_content");
      bytes += Buffer.byteLength(value);
    }
    if (bytes > 16 * 1024 * 1024) throw new Error("sandbox_review_limit");
    const old = baseline.files.get(change.path);
    if (change.before !== (old?.text ?? null) || (old && digest(old.text) !== old.sha256) ||
        (change.after === change.before && change.executable === Boolean(old && old.mode & 0o111)) ||
        (change.after === null && !old)) throw new Error("sandbox_review_baseline");
    let relative = parts.slice(0, -1).join("/");
    const parent = baseline.directories.get(relative) ?? null;
    while (relative && !baseline.directories.has(relative)) {
      const next = posix.dirname(relative);
      relative = next === "." ? "" : next;
    }
    const original: Original | null = old ? {
      device: old.device, inode: old.inode, birthtimeNs: old.birthtimeNs, mtimeNs: old.mtimeNs,
      ctimeNs: old.ctimeNs, mode: old.mode, size: old.size, links: old.links, sha256: old.sha256,
    } : null;
    return {...change, original, parent, ...(!parent ? {ancestor: {relative,
      identity: baseline.directories.get(relative) ?? baseline.rootIdentity}} : {})};
  });
}

/** Older proposals captured only the project root when a new immediate subdirectory was absent. */
export function reviewDirectoryAnchor(file: ReviewedFile, proposal?: Pick<Proposal, "rootIdentity" | "ignoreFingerprint">): DirectoryAnchor | undefined {
  if (file.original || file.before !== null || !relativeName(file.path)) return;
  if (file.ancestor) {
    const path = file.ancestor.relative;
    if (path === "" || (relativeName(path) && file.path.startsWith(path + "/"))) return file.ancestor;
    return;
  }
  if (proposal?.ignoreFingerprint && file.path.split("/").length === 2)
    return {relative: "", identity: proposal.rootIdentity};
}

export function downloadOnlyReason(file: ReviewedFile, proposal?: Pick<Proposal, "rootIdentity" | "ignoreFingerprint">): string | undefined {
  if (file.ignored) return "Ignored project path or unverified ignore rules";
  if (file.after === null) return "File deletion";
  if (!file.parent && !reviewDirectoryAnchor(file, proposal)) return "Unverified parent directory";
  if (file.executable !== Boolean(file.original && file.original.mode & 0o111)) return "Executable permission change";
  if (Buffer.byteLength(file.after) > 1_048_576 || (file.original?.size ?? 0) > 1_048_576)
    return "File exceeds the direct apply limit";
}

export function parentPath(root: string, file: ReviewedFile): string {
  return dirname(join(root, file.path));
}
