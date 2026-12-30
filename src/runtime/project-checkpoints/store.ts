import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SessionProject } from "../../sessions/project-binding.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { createPrivateFile, privateText, syncDir } from "../command-sandbox/review/persistence.js";
import { ensurePrivateRuntimeDirectory } from "../local-host/private-directory.js";
import { checkpointLimits, type CheckpointSummary, type ProjectCheckpoint } from "./contracts.js";
import { retainedCheckpointIds } from "./retention.js";
import { checkpointRootIdentity } from "./eligibility.js";

const hexadecimalId = /^[a-f0-9]{64}$/u;
const maxManifestBytes = 25 * 1024 * 1024;
type StoredSummary = CheckpointSummary & {owner: string; sessionKey: string; digest: string; storedBytes: number};

function digest(value: string) { return createHash("sha256").update(value).digest("hex"); }

export function checkpointId(projectId: string, sessionId: string, requestId: string, mutationId?: string): string {
  const key = [projectId, sessionId, requestId];
  if (mutationId !== undefined) key.push(mutationId);
  return digest(JSON.stringify(key));
}

function ownerId(projectId: string, sessionId: string, rootIdentity: string): string {
  return digest(JSON.stringify([projectId, sessionId, rootIdentity]));
}

function publicSummary(point: CheckpointSummary): CheckpointSummary {
  const {id, createdAt, status, skipped, fileCount} = point;
  return {id, createdAt, status, skipped, fileCount};
}

async function readIndex(root: string): Promise<StoredSummary[]> {
  const found: StoredSummary[] = [];
  for (const entry of await readdir(root, {withFileTypes: true})) {
    if (entry.name === ".locks") continue;
    const directory = join(root, entry.name);
    // All writers hold this lock from creating their stage until publication.
    if (/^(?:\.pending-[A-Za-z0-9]{6}|\.retired-[a-f0-9]{64})$/u.test(entry.name) && entry.isDirectory()) {
      await rm(directory, {recursive: true});
      continue;
    }
    if (!entry.isDirectory() || !hexadecimalId.test(entry.name)) throw new Error("project_checkpoint_store_invalid");
    const summaryText = await privateText(join(directory, "summary.json"), 2048);
    const summary: StoredSummary = JSON.parse(summaryText);
    if (summary.id !== entry.name || !hexadecimalId.test(summary.owner) || !hexadecimalId.test(summary.sessionKey) || !hexadecimalId.test(summary.digest)
        || !Number.isFinite(Date.parse(summary.createdAt)) || !Number.isSafeInteger(summary.fileCount)
        || !Number.isSafeInteger(summary.skipped) || summary.fileCount < 0 || summary.skipped < 0
        || summary.fileCount > checkpointLimits.files || summary.status !== (summary.skipped ? "partial" : "complete"))
      throw new Error("project_checkpoint_store_invalid");
    const content = await lstat(join(directory, "point.json"));
    if (!content.isFile() || content.nlink !== 1 || content.size > maxManifestBytes) throw new Error("project_checkpoint_store_invalid");
    summary.storedBytes = content.size + Buffer.byteLength(summaryText);
    found.push(summary);
  }
  return found.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
}

async function retireCheckpoint(root: string, id: string): Promise<void> {
  const retired = join(root, ".retired-" + id);
  await rename(join(root, id), retired);
  await rm(retired, {recursive: true});
}

/** Each pool has an independent writer lock, quota and retention window. */
function checkpointStore(directory: string, expiresAt?: (createdAt: number) => number) {
  async function storeExists(runtimeDir: string) {
    try { await lstat(join(runtimeDir, directory)); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async function prune(runtimeDir: string): Promise<number | undefined> {
    if (!await storeExists(runtimeDir)) return;
    const oldest = await lockedStore(runtimeDir, async root => (await retainedIndex(root)).at(-1));
    if (oldest) return expiresAt?.(Date.parse(oldest.createdAt));
  }

  async function lockedStore<T>(runtimeDir: string, action: (root: string) => Promise<T>): Promise<T> {
    const root = join(await realpath(runtimeDir), directory);
    await ensurePrivateRuntimeDirectory(root);
    const locks = join(root, ".locks");
    await ensurePrivateRuntimeDirectory(locks);
    return withFileLock(join(locks, "writer"), () => action(root), {waitMs: 3000});
  }

  async function retainedIndex(root: string, preserveId?: string): Promise<StoredSummary[]> {
    const found = await readIndex(root);
    // A fresh point is durably published before eviction and wins timestamp ties.
    if (preserveId) found.sort((left, right) => Number(right.id === preserveId) - Number(left.id === preserveId));
    const retained = retainedCheckpointIds(found, Date.now(), expiresAt);
    for (const point of found) {
      if (retained.has(point.id)) continue;
      await retireCheckpoint(root, point.id);
    }
    return found.filter(point => retained.has(point.id));
  }

  async function list(runtimeDir: string, project: SessionProject, sessionId: string, identity: string): Promise<CheckpointSummary[]> {
    const owner = ownerId(project.id, sessionId, identity);
    return lockedStore(runtimeDir, async root => (await retainedIndex(root)).filter(point => point.owner === owner).map(publicSummary));
  }

  async function read(runtimeDir: string, project: SessionProject, sessionId: string, id: string, identity: string): Promise<ProjectCheckpoint> {
    if (!hexadecimalId.test(id)) throw new Error("project_checkpoint_unavailable");
    const owner = ownerId(project.id, sessionId, identity);
    return lockedStore(runtimeDir, async root => {
      const summary = (await retainedIndex(root)).find(point => point.id === id && point.owner === owner);
      if (!summary) throw new Error("project_checkpoint_unavailable");
      const text = await privateText(join(root, id, "point.json"), maxManifestBytes);
      if (digest(text) !== summary.digest) throw new Error("project_checkpoint_store_invalid");
      const point: ProjectCheckpoint = JSON.parse(text);
      if (point.version !== 1 || point.rootIdentity !== identity || point.projectId !== project.id || point.sessionId !== sessionId ||
          checkpointId(point.projectId, point.sessionId, point.requestId, point.mutationId) !== id ||
          JSON.stringify(publicSummary(point)) !== JSON.stringify(publicSummary(summary)) ||
          !Array.isArray(point.files) || point.files.length !== summary.fileCount) throw new Error("project_checkpoint_store_invalid");
      return point;
    });
  }

  /** Called after the session has been physically deleted, under the capture writer's lock. */
  async function deleteSession(runtimeDir: string, sessionId: string): Promise<void> {
    if (!await storeExists(runtimeDir)) return;
    const sessionKey = digest(sessionId);
    await lockedStore(runtimeDir, async root => {
      for (const entry of await readIndex(root)) {
        if (entry.sessionKey === sessionKey) await retireCheckpoint(root, entry.id);
      }
    });
  }

  async function save(runtimeDir: string, point: ProjectCheckpoint, assertSessionLive?: () => Promise<void>): Promise<CheckpointSummary> {
    return lockedStore(runtimeDir, async root => {
      await assertSessionLive?.();
      const existing = (await retainedIndex(root)).find(entry => entry.id === point.id);
      const owner = ownerId(point.projectId, point.sessionId, point.rootIdentity);
      if (existing && existing.owner !== owner) throw new Error("project_checkpoint_root_changed");
      if (existing) return publicSummary(existing);
      const content = JSON.stringify(point);
      if (Buffer.byteLength(content) > maxManifestBytes) throw new Error("project_checkpoint_limit");
      const summary = {...publicSummary(point), owner, sessionKey: digest(point.sessionId), digest: digest(content)};
      const temporary = await mkdtemp(join(root, ".pending-"));
      try {
        await createPrivateFile(join(temporary, "point.json"), content);
        await createPrivateFile(join(temporary, "summary.json"), JSON.stringify(summary));
        await syncDir(temporary);
        await rename(temporary, join(root, point.id));
        await syncDir(root);
        await syncDir(runtimeDir);
      } finally { await rm(temporary, {recursive: true, force: true}); }
      const retained = await retainedIndex(root, point.id);
      if (expiresAt && !retained.some(entry => entry.id === point.id)) throw new Error("project_checkpoint_unavailable");
      return publicSummary(summary);
    });
  }

  return { list, read, save, deleteSession, prune };
}

const projectStore = checkpointStore("project-checkpoints");
export const workFolderStore = checkpointStore("work-folder-checkpoints", created => created + 7 * 24 * 60 * 60 * 1000);

export async function listProjectCheckpoints(runtimeDir: string, project: SessionProject, sessionId: string) {
  return projectStore.list(runtimeDir, project, sessionId, await checkpointRootIdentity(project, runtimeDir));
}

export async function readProjectCheckpoint(runtimeDir: string, project: SessionProject, sessionId: string, id: string) {
  if (!hexadecimalId.test(id)) throw new Error("project_checkpoint_unavailable");
  return projectStore.read(runtimeDir, project, sessionId, id, await checkpointRootIdentity(project, runtimeDir));
}

export const saveProjectCheckpoint = projectStore.save;
export const deleteSessionProjectCheckpoints = projectStore.deleteSession;
