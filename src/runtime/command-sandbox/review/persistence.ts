import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, opendir, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock } from "../../adapters/long-term-memory/file-lock.js";
import { assertPrivateRuntimeAccess } from "../../local-host/private-access.js";
import { ensurePrivateRuntimeDirectory } from "../../local-host/private-directory.js";
import type { WorkspaceIdentity } from "../workspace/contracts.js";
import { digest, maxProposalBytes, type FileStatus, type Proposal, type ReviewedFile } from "./contracts.js";

const identifier = /^[a-f0-9]{64}$/u;
const maxSets = 24, maxStoredBytes = 96 * 1024 * 1024;
export type SessionFile = ReviewedFile & { fileVersion?: string };
export type SessionSnapshot = {
  version: 1; nonce: string; createdAt: string; sourceRoot: ""; sessionKey: string; revision: number; files: SessionFile[];
};
export type ReviewSummary = { id: string; createdAt: string; sourceRoot: string; count: number; sessionKey?: string; revision?: number };

function directoryOf(root: string, id: string) {
  if (!identifier.test(id)) throw new Error("sandbox_review_reference");
  return join(root, id);
}

export async function reviewRoot(stateDir: string, create = false): Promise<string> {
  if (create) await ensurePrivateRuntimeDirectory(stateDir);
  const base = await realpath(stateDir);
  const root = join(base, "reviews");
  if (create) await ensurePrivateRuntimeDirectory(root);
  for (const path of [base, root]) {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("sandbox_review_store");
    await assertPrivateRuntimeAccess(path, info, "sandbox_review_store");
  }
  return root;
}

export async function syncDir(directory: string) {
  if (process.platform === "win32") return;
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

export async function createPrivateFile(path: string, text: string) {
  const fd = await open(path, "wx", 0o600);
  try { await fd.writeFile(text); await fd.sync(); } finally { await fd.close(); }
}

export async function privateText(path: string, maximum: number): Promise<string> {
  const before = await lstat(path);
  if (!before.isFile() || before.nlink !== 1 || before.size > maximum) throw new Error("sandbox_review_store");
  const fd = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== before.size || stat.ino !== before.ino || stat.dev !== before.dev)
      throw new Error("sandbox_review_store");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await fd.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error("sandbox_review_store");
      offset += bytesRead;
    }
    return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
  } finally { await fd.close(); }
}

export async function storedIds(root: string) {
  const ids: string[] = [];
  for await (const entry of await opendir(root)) {
    if (!identifier.test(entry.name)) continue;
    if (!entry.isDirectory() || ids.length >= maxSets + 1) throw new Error("sandbox_review_store");
    ids.push(entry.name);
  }
  return ids;
}

export async function readProposal(root: string, id: string): Promise<Proposal | SessionSnapshot> {
  const directory = directoryOf(root, id);
  if (await realpath(directory) !== directory) throw new Error("sandbox_review_store");
  const text = await privateText(join(directory, "proposal.json"), maxProposalBytes);
  if (digest(text) !== id) throw new Error("sandbox_review_store");
  const proposal: Proposal | SessionSnapshot = JSON.parse(text);
  if (proposal.version !== 1) throw new Error("sandbox_review_store");
  return proposal;
}

export async function readSummary(root: string, id: string): Promise<ReviewSummary> {
  const directory = directoryOf(root, id);
  if (await realpath(directory) !== directory) throw new Error("sandbox_review_store");
  const value: ReviewSummary = JSON.parse(await privateText(join(directory, "summary.json"), 8192));
  if (value.id !== id || typeof value.sourceRoot !== "string" || typeof value.createdAt !== "string" ||
      !Number.isSafeInteger(value.count) || value.count < (value.sessionKey ? 0 : 1) || value.count > 128) throw new Error("sandbox_review_store");
  return value;
}

export function lockReviews<T>(root: string, action: () => Promise<T>): Promise<T> {
  return withFileLock(join(root, ".lock"), action, {waitMs: 10_000});
}

export async function withSavedProposal<T>(root: string, proposal: Proposal,
  action: (id: string) => Promise<T>): Promise<T> {
  return lockReviews(root, async () => action(await writeLockedProposal(root, proposal)));
}

/** Caller holds the review lock. A replacement is durable before older snapshots are retired. */
export async function writeLockedProposal(root: string, proposal: Proposal | SessionSnapshot, replaces: readonly string[] = []) {
  const serialized = JSON.stringify(proposal), bytes = Buffer.byteLength(serialized);
  if (bytes > maxProposalBytes) throw new Error("sandbox_review_limit");
  const existing = (await storedIds(root)).filter(id => !replaces.includes(id));
  let total = bytes;
  for (const id of existing) total += (await lstat(join(directoryOf(root, id), "proposal.json"))).size;
  if (existing.length >= maxSets || total > maxStoredBytes) throw new Error("sandbox_review_storage_full");
  const id = digest(serialized), temporary = await mkdtemp(join(root, ".stage-"));
  try {
    await createPrivateFile(join(temporary, "proposal.json"), serialized);
    const summary: ReviewSummary = {id, createdAt: proposal.createdAt, sourceRoot: proposal.sourceRoot, count: proposal.files.length,
      ...("sessionKey" in proposal ? {sessionKey: proposal.sessionKey, revision: proposal.revision} : {})};
    await createPrivateFile(join(temporary, "summary.json"), JSON.stringify(summary));
    await syncDir(temporary);
    await rename(temporary, directoryOf(root, id));
    await syncDir(root);
  } finally { await rm(temporary, {force: true, recursive: true}); }
  for (const previous of replaces) await removeProposal(root, previous);
  return id;
}

export async function fileStatus(root: string, id: string, index: number): Promise<FileStatus> {
  try {
    const value = await privateText(join(directoryOf(root, id), "file-" + index), 16);
    if (value === "applied" || value === "applying" || value === "patch-only") return value;
    throw new Error("sandbox_review_store");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "pending";
    throw error;
  }
}

/** Only directories created for this exact immutable proposal may be reused by its siblings. */
export async function recordedDirectory(root: string, id: string, relative: string): Promise<WorkspaceIdentity | undefined> {
  try {
    return JSON.parse(await privateText(join(directoryOf(root, id), "dir-" + digest(relative)), 2048)) as WorkspaceIdentity;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function recordDirectory(root: string, id: string, relative: string, identity: WorkspaceIdentity) {
  const directory = directoryOf(root, id);
  await createPrivateFile(join(directory, "dir-" + digest(relative)), JSON.stringify(identity));
  await syncDir(directory);
}

export async function markFile(root: string, id: string, index: number, status: Exclude<FileStatus, "pending">) {
  const directory = directoryOf(root, id), marker = join(directory, "file-" + index);
  if (status === "applying") await createPrivateFile(marker, status);
  else {
    const next = join(directory, ".mark-" + randomUUID());
    try { await createPrivateFile(next, status); await rename(next, marker); }
    finally { await rm(next, {force: true}); }
  }
  await syncDir(directory);
}

/** Only called while the review lock is held and the native rename confirmed no mutation. */
export async function clearUncommittedRename(root: string, id: string, index: number) {
  if (await fileStatus(root, id, index) !== "applying") throw new Error("sandbox_review_result_unknown");
  const directory = directoryOf(root, id);
  await rm(join(directory, "file-" + index));
  await syncDir(directory);
}

export async function removeProposal(root: string, id: string, authorize?: (proposal: Proposal | SessionSnapshot) => void) {
  const directory = directoryOf(root, id);
  const proposal = await readProposal(root, id);
  authorize?.(proposal);
  const removed = join(root, ".discard-" + randomUUID());
  await rename(directory, removed);
  await syncDir(root);
  await rm(removed, {recursive: true});
}
