import { DirectoryAuthorityError } from "../../../shared/directory-authority/errors.js";
import { randomUUID } from "node:crypto";
import type { WorkspaceBaseline } from "../workspace/contracts.js";
import { applyReviewedFile } from "./apply.js";
import { downloadOnlyReason, validateReviewedFiles, verifyDirectory, type Proposal, type ReviewChange } from "./contracts.js";
import { sameStagedIgnoreRules, withReviewIgnore } from "./ignore.js";
import { reviewMetadataReason } from "./metadata.js";
import { renderSandboxPatch } from "./patch.js";
import { resolveProjectParent } from "./project-parent.js";
import { fileStatus, lockReviews, markFile, readProposal, readSummary, removeProposal, reviewRoot,
  storedIds, withSavedProposal, type ReviewSummary } from "./persistence.js";

async function createReviewOperation<T>(stateDir: string, sourceRoot: string, baseline: WorkspaceBaseline,
  changes: readonly ReviewChange[], operation: (root: string, id: string, proposal: Proposal,
    allowed: (path: string) => Promise<boolean>) => Promise<T>, signal?: AbortSignal): Promise<T> {
  await verifyDirectory(sourceRoot, baseline.rootIdentity);
  const files = validateReviewedFiles(sourceRoot, baseline, changes);
  const root = await reviewRoot(stateDir, true);
  return withReviewIgnore(sourceRoot, root, sourceRoot === baseline.trustedAgentWorkRoot, async allowed => {
    for (const file of files) {
      signal?.throwIfAborted();
      if (!baseline.ignoreFingerprint || !await sameStagedIgnoreRules(sourceRoot, file.path, baseline) || !await allowed(file.path)) file.ignored = true;
    }
    const proposal: Proposal = {version: 1, nonce: randomUUID(), createdAt: new Date().toISOString(),
      sourceRoot, rootIdentity: baseline.rootIdentity, ...(signal ? {automatic: true} : {}), ignoreFingerprint: baseline.ignoreFingerprint,
      trustedAgentWorkRoot: baseline.trustedAgentWorkRoot, selectedProject: baseline.selectedProject, files};
    return withSavedProposal(root, proposal, id => operation(root, id, proposal, allowed));
  }, signal, baseline.ignoreFingerprint);
}

export async function saveSandboxChanges(stateDir: string, sourceRoot: string, baseline: WorkspaceBaseline,
  changes: readonly ReviewChange[]): Promise<string> {
  return createReviewOperation(stateDir, sourceRoot, baseline, changes, async (_root, id) => id);
}

export async function persistAndApplySandboxChanges(stateDir: string, sourceRoot: string, baseline: WorkspaceBaseline,
  changes: readonly ReviewChange[], signal: AbortSignal, appliedPaths?: Set<string>): Promise<{applied: number; pending: number; changeSetId?: string}> {
  return createReviewOperation(stateDir, sourceRoot, baseline, changes, async (root, id, proposal, allowed) => {
    let applied = 0;
    for (const [index, file] of proposal.files.entries()) {
      if (signal.aborted) break;
      if (downloadOnlyReason(file)) continue;
      try {
        await applyOne(root, id, proposal, index, allowed, signal);
        appliedPaths?.add(file.path);
        ++applied;
      } catch {
        // The journal retains each pending or unknown write. Continue independent
        // files; cancellation stops the next file without hiding completed work.
      }
    }
    const pending = proposal.files.length - applied;
    if (pending) return {applied, pending, changeSetId: id};
    await removeProposal(root, id);
    return {applied, pending};
  }, signal);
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

export async function readSandboxReview(stateDir: string, id: string, inspectedIndex?: number) {
  const root = await reviewRoot(stateDir);
  return lockReviews(root, async () => {
    const proposal = await readProposal(root, id);
    const {createdAt, sourceRoot, files} = proposal;
    const pendingPatch = "automatic" in proposal && proposal.automatic === true;
    const exportOnly = sourceRoot === "";
    const reviewed = await Promise.all(files.map(async (file, index) => {
      const status = await fileStatus(root, id, index);
      const downloadOnly = exportOnly ? "Temporary session file" : status === "patch-only" ? "The replacement has different file metadata" :
        downloadOnlyReason(file, "rootIdentity" in proposal ? proposal : undefined) ??
          (index === inspectedIndex ? await reviewMetadataReason(sourceRoot, file) : undefined);
      return {path: file.path, before: file.before, after: file.after, executable: file.executable,
        wasExecutable: Boolean(file.original && file.original.mode & 0o111), status, downloadOnly};
    }));
    return {id, createdAt, sourceRoot, exportOnly, pendingPatch, files: reviewed,
      ...("sessionKey" in proposal ? {sessionKey: proposal.sessionKey} : {}),
      ...("rootIdentity" in proposal ? {rootIdentity: {device: proposal.rootIdentity.device,
        inode: proposal.rootIdentity.inode, birthtimeNs: proposal.rootIdentity.birthtimeNs}} : {}),
      ...("selectedProject" in proposal && proposal.selectedProject ? {projectId: proposal.selectedProject.id} : {})};
  });
}

export async function downloadSandboxPatch(stateDir: string, id: string) {
  const root = await reviewRoot(stateDir);
  return lockReviews(root, async () => {
    const proposal = await readProposal(root, id);
    if (!("automatic" in proposal) || !proposal.automatic) return renderSandboxPatch(proposal.files);
    const statuses = await Promise.all(proposal.files.map((_, index) => fileStatus(root, id, index)));
    return renderSandboxPatch(proposal.files.filter((_, index) => statuses[index] !== "applied"));
  });
}

async function applyOne(root: string, id: string, proposal: Proposal, index: number,
  allowed: (path: string) => Promise<boolean>, signal?: AbortSignal): Promise<void> {
  const file = proposal.files[index];
  if (!file) throw new Error("sandbox_review_reference");
  const status = await fileStatus(root, id, index);
  if (status === "applied") return;
  if (status === "applying") throw new Error("sandbox_review_result_unknown");
  if (status === "patch-only") throw new Error("sandbox_review_metadata");
  if (file.ignored || !await allowed(file.path)) throw new Error("sandbox_review_ignored");
  try {
    const resolved = await resolveProjectParent(root, id, proposal, file, allowed, signal);
    await applyReviewedFile(proposal, resolved, async () => {
      signal?.throwIfAborted();
      await markFile(root, id, index, "applying");
    }, signal);
  } catch (error) {
    // A missing success receipt must never authorize retrying an uncertain write.
    if (error instanceof DirectoryAuthorityError && error.code === "sandbox_review_metadata")
      await markFile(root, id, index, "patch-only");
    throw error;
  }
  await markFile(root, id, index, "applied");
}

export async function applySandboxReviewFile(stateDir: string, id: string, index: number): Promise<void> {
  if (!Number.isSafeInteger(index) || index < 0) throw new Error("sandbox_review_reference");
  const root = await reviewRoot(stateDir);
  await lockReviews(root, async () => {
    const proposal = await readProposal(root, id);
    if ("sessionKey" in proposal || !proposal.sourceRoot) throw new Error("sandbox_review_export_only");
    await withReviewIgnore(proposal.sourceRoot, root, proposal.sourceRoot === proposal.trustedAgentWorkRoot,
      allowed => applyOne(root, id, proposal, index, allowed), undefined, proposal.ignoreFingerprint);
  });
}

export async function discardSandboxReview(stateDir: string, id: string) {
  const root = await reviewRoot(stateDir);
  return lockReviews(root, () => removeProposal(root, id));
}
