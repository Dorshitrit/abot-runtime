import { randomUUID } from "node:crypto";
import { readProjectFileState } from "../../shared/project-files/file-state.js";
import { isAgentWorkSource } from "../command-sandbox/agent-work-source.js";
import type { SandboxProjectIdentity } from "../command-sandbox/request-authority.js";
import { sameWorkspaceIdentity, type WorkspaceBaselineFile } from "../command-sandbox/workspace/contracts.js";
import { checkpointLimits, type CheckpointFile, type CheckpointTarget } from "./contracts.js";
import { canonicalCheckpointProtectedPaths, checkpointTargetIdentity, prepareCheckpointFileReads } from "./eligibility.js";
import { checkpointId, workFolderStore } from "./store.js";

type WorkFolderBackup = {
  runtimeDir: string;
  source: SandboxProjectIdentity;
  sessionId: string;
  requestId: string;
  originals: ReadonlyMap<string, WorkspaceBaselineFile>;
  protectedPaths?: readonly string[];
  signal?: AbortSignal;
  assertSessionLive?: () => Promise<void>;
};

/** Adapt the configured source to the shared file reader without registering a project. */
export function workFolderTarget(runtimeDir: string, source: SandboxProjectIdentity, protectedPaths: readonly string[] = []): CheckpointTarget {
  if (!isAgentWorkSource(source)) throw new Error("project_checkpoint_root_changed");
  return {runtimeDir, protectedPaths, workFolder: source,
    project: {id: source.id, name: source.id, directory: source.directory}};
}

export function workFolderRootIdentity(target: CheckpointTarget) {
  if (!target.workFolder) throw new Error("project_checkpoint_root_changed");
  return checkpointTargetIdentity(target);
}

export async function listWorkFolderCheckpoints(target: CheckpointTarget, sessionId: string) {
  return workFolderStore.list(target.runtimeDir, target.project, sessionId, await workFolderRootIdentity(target));
}

export async function readWorkFolderCheckpoint(target: CheckpointTarget, sessionId: string, id: string) {
  return workFolderStore.read(target.runtimeDir, target.project, sessionId, id, await workFolderRootIdentity(target));
}

export const pruneWorkFolderCheckpoints = workFolderStore.prune;
export const deleteSessionWorkFolderCheckpoints = workFolderStore.deleteSession;

function requireCompleteBatch(originals: WorkFolderBackup["originals"]) {
  if (!originals.size || originals.size > checkpointLimits.files) throw new Error("project_checkpoint_limit");
  let total = 0;
  for (const file of originals.values()) {
    if (file.size > checkpointLimits.fileBytes) throw new Error("project_checkpoint_file_unavailable");
    total += file.size;
    if (total > checkpointLimits.pointBytes) throw new Error("project_checkpoint_limit");
  }
}

/** The entire writeback shares one durable point. Never publish a partial set of originals. */
export async function saveWorkFolderCheckpoint(input: WorkFolderBackup) {
  const {runtimeDir, source, sessionId, requestId, signal} = input;
  signal?.throwIfAborted();
  if (!sessionId || !requestId) throw new Error("project_checkpoint_session_unavailable");
  const originals = new Map(input.originals);
  requireCompleteBatch(originals);
  const protectedPaths = await canonicalCheckpointProtectedPaths(runtimeDir, input.protectedPaths);
  const target = {...workFolderTarget(runtimeDir, source, protectedPaths), signal};
  const rootIdentity = await workFolderRootIdentity(target);
  const read = await prepareCheckpointFileReads(target, [...originals.keys()]);
  const files: CheckpointFile[] = [];
  const versions = new Map<string, string>();
  for (const [path, original] of originals) {
    signal?.throwIfAborted();
    const file = await read(path);
    if (file.kind !== "file") throw new Error("project_checkpoint_file_unavailable");
    if (!sameWorkspaceIdentity(file.identity, original) || file.sha256 !== original.sha256)
      throw new Error("project_checkpoint_file_changed");
    versions.set(path, file.version);
    files.push({kind: "file", path, bytes: file.bytes.toString("base64"), sha256: file.sha256, mode: file.mode});
  }
  const mutationId = randomUUID();
  return workFolderStore.save(runtimeDir, {
    version: 1, id: checkpointId(source.id, sessionId, requestId, mutationId), projectId: source.id,
    rootIdentity, requestId, sessionId, mutationId, createdAt: new Date().toISOString(),
    status: "complete", fileCount: files.length, skipped: 0, files,
  }, async () => {
    signal?.throwIfAborted();
    await input.assertSessionLive?.();
    if (rootIdentity !== await workFolderRootIdentity(target)) throw new Error("project_checkpoint_root_changed");
    // Recheck the observed versions without running Git inside the shared lock.
    // The writeback owner still checks each target before publishing changes.
    for (const [path, version] of versions) {
      signal?.throwIfAborted();
      const current = await readProjectFileState(source.directory, path, BigInt(source.device));
      if (current.kind !== "file" || current.version !== version)
        throw new Error("project_checkpoint_file_changed");
    }
    signal?.throwIfAborted();
  });
}
