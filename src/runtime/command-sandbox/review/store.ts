import { summarizeReviewedWrites } from "./write-outcomes.js";
import { DirectoryAuthorityError } from "../../../shared/directory-authority/errors.js";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileStatVersion } from "../../../shared/file-stat-version.js";
import type { WorkspaceBaseline } from "../workspace/contracts.js";
import { applyReviewedFile } from "./apply.js";
import { applyReviewedRename, SandboxRenameNotCommittedError } from "./rename.js";
import { downloadOnlyReason, renameDestination, validateReviewedFiles, verifyDirectory, type Proposal, type ReviewChange, type ReviewedFile } from "./contracts.js";
import { sameStagedIgnoreRules, withReviewIgnore } from "./ignore.js";
import { inspectReviewMetadata, protectedMetadataReason, reviewMetadataReason } from "./metadata.js";
import { renderSandboxPatch } from "./patch.js";
import { resolveProjectParent } from "./project-parent.js";
import { backUpReviewedOriginal, type ReviewBackupAccess, type ReviewBackupContext } from "./project-backup.js";
import { clearUncommittedRename, fileStatus, lockReviews, markFile, readProposal, readSummary, removeProposal, reviewRoot,
  storedIds, withSavedProposal, type ReviewSummary } from "./persistence.js";

export async function saveSandboxChanges(stateDir: string, sourceRoot: string, baseline: WorkspaceBaseline,
  changes: readonly ReviewChange[], backup?: ReviewBackupContext): Promise<string> {
  return (await saveSandboxReviewWithReceipt(stateDir, sourceRoot, baseline, changes, backup)).changeSetId;
}

/** Explicit review only. Authorized folders use the ordinary command sync path. */
export async function saveSandboxReviewWithReceipt(stateDir: string, sourceRoot: string, baseline: WorkspaceBaseline,
  changes: readonly ReviewChange[], backup?: ReviewBackupContext) {
  await verifyDirectory(sourceRoot, baseline.rootIdentity);
  const files = validateReviewedFiles(sourceRoot, baseline, changes);
  const root = await reviewRoot(stateDir, true);
  return withReviewIgnore(sourceRoot, root, sourceRoot === baseline.trustedAgentWorkRoot, async allowed => {
    for (const file of files) {
      if (!baseline.ignoreFingerprint || !await sameStagedIgnoreRules(sourceRoot, file.path, baseline) || !await allowed(file.path)) file.ignored = true;
    }
    const proposal: Proposal = {version: 1, nonce: randomUUID(), createdAt: new Date().toISOString(),
      sourceRoot, rootIdentity: baseline.rootIdentity, ignoreFingerprint: baseline.ignoreFingerprint,
      trustedAgentWorkRoot: baseline.trustedAgentWorkRoot, selectedProject: baseline.selectedProject, backupOwner: backup?.owner,
      ...(sourceRoot === baseline.trustedAgentWorkRoot ? {agentWorkRemovals: true as const} : {}), files};
    return withSavedProposal(root, proposal, async changeSetId => ({changeSetId, remainingChanges: summarizeReviewedWrites(proposal)}));
  }, undefined, baseline.ignoreFingerprint);
}

export async function listSandboxReviews(stateDir: string): Promise<ReviewSummary[]> {
  let root: string;
  try { root = await reviewRoot(stateDir); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return lockReviews(root, async () => {
    const reviews = [];
    for (const id of await storedIds(root)) reviews.push(await readSummary(root, id));
    return reviews.sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  });
}

type ProjectInspection = {id: string; directory: string; signal: AbortSignal};

// Older proposals can still have protected files marked pending. Inspect their captured
// sources sequentially, after releasing the journal lock, only for the bound local project.
async function inspectPendingProjectFiles(root: string, proposal: Proposal,
  rows: {status: string; downloadOnly?: string}[], inspection: ProjectInspection) {
  const {sourceRoot, selectedProject} = proposal;
  if (process.platform !== "darwin" || inspection.directory !== sourceRoot ||
      (selectedProject && selectedProject.id !== inspection.id)) return;
  const pending = rows.flatMap((row, index) =>
    row.status === "pending" && !row.downloadOnly && proposal.files[index].original ? [index] : []);
  if (!pending.length) return;
  try {
    await verifyDirectory(sourceRoot, proposal.rootIdentity);
    await withReviewIgnore(sourceRoot, root, sourceRoot === proposal.trustedAgentWorkRoot, async allowed => {
      for (const index of pending) {
        inspection.signal.throwIfAborted();
        const file = proposal.files[index];
        if (await allowed(file.path) && (await inspectReviewMetadata(sourceRoot, file, inspection.signal, "review")) === "protected")
          rows[index].downloadOnly = protectedMetadataReason;
      }
    }, inspection.signal, proposal.ignoreFingerprint);
  } catch {
    // A stale source or an unavailable observer cannot establish a metadata refusal.
    inspection.signal.throwIfAborted();
  }
}

export async function readSandboxReview(stateDir: string, id: string, inspection?: number | ProjectInspection) {
  const root = await reviewRoot(stateDir);
  const {proposal, review} = await lockReviews(root, async () => {
    const proposal = await readProposal(root, id);
    const {createdAt, sourceRoot, files} = proposal;
    const pendingPatch = "automatic" in proposal && proposal.automatic === true;
    const exportOnly = sourceRoot === "";
    const reviewed = await Promise.all(files.map(async (file, index) => {
      const destination = "rootIdentity" in proposal ? renameDestination(proposal, file) : undefined;
      const status = await fileStatus(root, id, destination ? files.indexOf(destination) : index);
      const downloadOnly = exportOnly ? "Temporary session file" : status === "patch-only" ? protectedMetadataReason :
        downloadOnlyReason(file, "rootIdentity" in proposal ? proposal : undefined) ??
          (index === inspection ? await reviewMetadataReason(sourceRoot, file) : undefined);
      return {path: file.path, before: file.before, after: file.after, executable: file.executable,
        ...(destination?.renamedFrom ? {rename: {from: destination.renamedFrom, to: destination.path}} : {}),
        wasExecutable: Boolean(file.original && file.original.mode & 0o111), status, downloadOnly};
    }));
    const review = {id, createdAt, sourceRoot, exportOnly, pendingPatch, files: reviewed,
      ...("sessionKey" in proposal ? {sessionKey: proposal.sessionKey} : {}),
      ...("rootIdentity" in proposal ? {rootIdentity: {device: proposal.rootIdentity.device,
        inode: proposal.rootIdentity.inode, birthtimeNs: proposal.rootIdentity.birthtimeNs}} : {}),
      ...("selectedProject" in proposal && proposal.selectedProject ? {projectId: proposal.selectedProject.id} : {})};
    return {proposal, review};
  });

  if (typeof inspection === "object" && "rootIdentity" in proposal)
    await inspectPendingProjectFiles(root, proposal, review.files, inspection);
  return review;
}

export async function downloadSandboxPatch(stateDir: string, id: string) {
  const root = await reviewRoot(stateDir);
  return lockReviews(root, async () => {
    const proposal = await readProposal(root, id);
    if (!("automatic" in proposal) || !proposal.automatic) return renderSandboxPatch(proposal.files);
    const statuses = await Promise.all(proposal.files.map((file, index) => {
      const destination = renameDestination(proposal, file);
      return fileStatus(root, id, destination ? proposal.files.indexOf(destination) : index);
    }));
    return renderSandboxPatch(proposal.files.filter((_, index) => statuses[index] !== "applied"));
  });
}

async function applyOne(root: string, id: string, proposal: Proposal, index: number,
  allowed: (path: string) => Promise<boolean>, signal?: AbortSignal, access?: ReviewBackupAccess): Promise<void> {
  const selected = proposal.files[index];
  if (!selected) throw new Error("sandbox_review_reference");
  const destination = renameDestination(proposal, selected);
  const file = destination ?? selected;
  if (destination) index = proposal.files.indexOf(destination);
  const status = await fileStatus(root, id, index);
  if (status === "applied") return;
  if (status === "applying") throw new Error("sandbox_review_result_unknown");
  if (status === "patch-only") throw new Error("sandbox_review_metadata");
  if (file.ignored || !await allowed(file.path)) throw new Error("sandbox_review_ignored");
  if (downloadOnlyReason(file, proposal)) throw new Error("sandbox_review_download_only");
  if (file.removed) {
    // A copy followed by unlink also removes the guest inode. Keep its host source
    // while a possible destination from this command is still waiting to be saved.
    for (const [otherIndex, other] of proposal.files.entries()) {
      if (other.after !== null && await fileStatus(root, id, otherIndex) !== "applied")
        throw new Error("sandbox_review_pending_writes");
    }
  }
  let marked = false;
  try {
    const starting = async () => {
      signal?.throwIfAborted();
      await markFile(root, id, index, "applying");
      marked = true;
    };
    const backup = (file: ReviewedFile, version: string) =>
      backUpReviewedOriginal(dirname(dirname(root)), proposal, file, version, access, signal);
    const source = destination && proposal.files.find(entry => entry.path === destination.renamedFrom);
    if (source && (source.ignored || !await allowed(source.path))) throw new Error("sandbox_review_ignored");
    let savedVersion: string | undefined;
    if (source && !file.parent) {
      // Creating a destination directory is already visible in the project.
      savedVersion = fileStatVersion(await lstat(join(proposal.sourceRoot, source.path), {bigint: true}));
      await backup(source, savedVersion);
    }
    const resolved = await resolveProjectParent(root, id, proposal, file, allowed, signal);
    if (source) {
      await applyReviewedRename(proposal, source, resolved, async (sourceVersion, destinationVersion) => {
        if (savedVersion !== undefined && savedVersion !== sourceVersion) throw new Error("sandbox_review_target_changed");
        if (savedVersion === undefined) await backup(source, sourceVersion);
        if (destinationVersion) await backup(resolved, destinationVersion);
        await starting();
      }, signal);
    } else {
      await applyReviewedFile(proposal, resolved, async version => {
        if (version) await backup(resolved, version);
        await starting();
      }, signal);
    }
  } catch (error) {
    if (marked && error instanceof SandboxRenameNotCommittedError) await clearUncommittedRename(root, id, index);
    // A missing success receipt must never authorize retrying an uncertain write.
    if (error instanceof DirectoryAuthorityError && error.code === "sandbox_review_metadata")
      await markFile(root, id, index, "patch-only");
    throw error;
  }
  await markFile(root, id, index, "applied");
}

export async function applySandboxReviewFile(stateDir: string, id: string, index: number, access?: ReviewBackupAccess): Promise<void> {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("sandbox_review_reference");
  const root = await reviewRoot(stateDir);
  await lockReviews(root, async () => {
    const proposal = await readProposal(root, id);
    if ("sessionKey" in proposal || !proposal.sourceRoot) throw new Error("sandbox_review_export_only");
    await withReviewIgnore(proposal.sourceRoot, root, proposal.sourceRoot === proposal.trustedAgentWorkRoot,
      allowed => applyOne(root, id, proposal, index, allowed, undefined, access), undefined, proposal.ignoreFingerprint);
  });
}

export async function discardSandboxReview(stateDir: string, id: string) {
  const root = await reviewRoot(stateDir);
  return lockReviews(root, () => removeProposal(root, id));
}
