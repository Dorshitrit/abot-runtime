import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, posix } from "node:path";
import { relativeName, type GuestChange } from "../bridge/changes.js";
import { capturedIdentity, workspaceLimits, type WorkspaceBaseline, type WorkspaceIdentity } from "../workspace/contracts.js";
import { checkProjectSourceRoot, isWithin, protectedWorkspaceText } from "../workspace/policy.js";

export type ReviewChange = GuestChange & Readonly<{before: string | null}>;
export type Original = WorkspaceIdentity & { sha256: string };
export type ReviewBackupOwner = Readonly<{projectId: string; sessionId: string; requestId: string}>;
type DirectoryAnchor = { relative: string; identity: WorkspaceIdentity };
export type ReviewedFile = ReviewChange & { original: Original | null; parent: WorkspaceIdentity | null; ancestor?: DirectoryAnchor; ignored?: true };
export type Proposal = {
  version: 1; nonce: string; createdAt: string; sourceRoot: string; rootIdentity: WorkspaceIdentity;
  automatic?: true; ignoreFingerprint?: string; trustedAgentWorkRoot?: string; selectedProject?: WorkspaceBaseline["selectedProject"];
  backupOwner?: ReviewBackupOwner; agentWorkRemovals?: true;
  /** The source folder stores no executable bit, so the sandbox copy's bit says nothing about the host file. */
  executableBitUnheld?: true; files: ReviewedFile[];
};

/** Whether a sandbox file's executable bit agrees with the host file it replaces or creates. */
export function executableBitAgrees(proposal: Pick<Proposal, "executableBitUnheld"> | undefined, executable: boolean, original: Original | null): boolean {
  return proposal?.executableBitUnheld === true || executable === Boolean(original && original.mode & 0o111);
}
type RemovalAuthority = Pick<Proposal, "backupOwner" | "agentWorkRemovals" | "sourceRoot" | "trustedAgentWorkRoot">;

/** A removal or rename needs a restore point, except in the agent work folder, where edits also apply without one. */
export function appliesRemovals(proposal: RemovalAuthority): boolean {
  const inAgentWork = proposal.agentWorkRemovals === true && proposal.sourceRoot !== "" && proposal.sourceRoot === proposal.trustedAgentWorkRoot;
  return Boolean(proposal.backupOwner) || inAgentWork;
}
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
  const keyOf = (path: string) => path.normalize("NFC").toLowerCase();
  const names = new Map(changes.map(change => [change.path, change]));
  if (names.size !== changes.length) throw new Error("sandbox_review_path");
  const renames = new Map<string, string>();
  for (const change of changes) {
    if (change.removed !== undefined && (change.removed !== true || change.after !== null))
      throw new Error("sandbox_review_baseline");
    if (change.renamedFrom === undefined) continue;
    const from = change.renamedFrom;
    const source = names.get(from);
    if (!relativeName(from) || from === change.path || change.after === null || !source ||
        source.after !== null || source.removed || !baseline.files.has(from) || renames.has(from))
      throw new Error("sandbox_review_baseline");
    renames.set(from, change.path);
  }
  const seen = new Map<string, string>();
  const existing = new Set([...baseline.files.keys(), ...baseline.directories.keys()].map(keyOf));
  const omitted = new Set(Array.from(baseline.omittedPaths ?? [], keyOf));
  let bytes = 0;
  return changes.map(change => {
    if (!relativeName(change.path) || typeof change.executable !== "boolean") throw new Error("sandbox_review_path");
    const key = change.path.normalize("NFC").toLowerCase();
    const otherName = change.renamedFrom ?? renames.get(change.path);
    const caseRename = otherName !== undefined && keyOf(otherName) === key;
    if ((seen.has(key) && (!caseRename || seen.get(key) !== otherName)) || baseline.directories.has(change.path) ||
        (existing.has(key) && !baseline.files.has(change.path) && !caseRename) ||
        baseline.protectedPaths?.some(path => isWithin(keyOf(path), keyOf(join(root, change.path))))) throw new Error("sandbox_review_path");
    const parts = change.path.split("/");
    for (let i = 1; i <= parts.length; ++i) {
      const prefix = parts.slice(0, i).join("/");
      if (omitted.has(keyOf(prefix))) throw new Error("sandbox_review_omitted_path");
      if (i < parts.length && existing.has(keyOf(prefix)) && !baseline.directories.has(prefix))
        throw new Error("sandbox_review_path");
    }
    seen.set(key, change.path);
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
        (!change.renamedFrom && change.after === change.before && change.executable === Boolean(old && old.mode & 0o111)) ||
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

export function renameDestination(proposal: Proposal, file: ReviewedFile): ReviewedFile | undefined {
  if (!appliesRemovals(proposal)) return;
  if (file.renamedFrom) return file;
  if (file.after === null) return proposal.files.find(entry => entry.renamedFrom === file.path);
}

export function downloadOnlyReason(file: ReviewedFile, proposal?: Proposal): string | undefined {
  if (file.ignored) return "Ignored project path or unverified ignore rules";
  const destination = proposal && renameDestination(proposal, file);
  if (proposal && destination) {
    const source = proposal.files.find(entry => entry.path === destination.renamedFrom);
    if (!source?.original || !source.parent || source.ignored || destination.ignored)
      return "Unverified rename source or destination";
    if (!destination.parent && !reviewDirectoryAnchor(destination, proposal)) return "Unverified parent directory";
    if (source.before !== destination.after || !executableBitAgrees(proposal, destination.executable, source.original))
      return "File content or permissions changed during the rename";
    if (source.original.size > 1_048_576 || (destination.original?.size ?? 0) > 1_048_576)
      return "File exceeds the direct apply limit";
    return;
  }
  if (file.after === null) {
    if (!proposal || !appliesRemovals(proposal) || !file.removed || !file.original || !file.parent) return "File deletion";
    if (file.original.size > 1_048_576) return "File exceeds the direct apply limit";
    return;
  }
  if (!file.parent && !reviewDirectoryAnchor(file, proposal)) return "Unverified parent directory";
  if (!executableBitAgrees(proposal, file.executable, file.original)) return "Executable permission change";
  if (Buffer.byteLength(file.after) > 1_048_576 || (file.original?.size ?? 0) > 1_048_576)
    return "File exceeds the direct apply limit";
}

export function parentPath(root: string, file: Pick<ReviewedFile, "path">): string {
  return dirname(join(root, file.path));
}
