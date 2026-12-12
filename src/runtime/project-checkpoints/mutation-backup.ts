import { randomUUID } from "node:crypto";
import type { CheckpointTarget } from "./contracts.js";
import {
  canonicalCheckpointProtectedPaths, checkpointRootIdentity, prepareCheckpointFileReads, requireRegisteredProject,
} from "./eligibility.js";
import { checkpointId, saveProjectCheckpoint } from "./store.js";

type MutationBackup = CheckpointTarget & {
  sessionId: string;
  requestId: string;
  path: string;
  expectedSha256: string;
  expectedVersion?: string;
  expectedRootIdentity?: string;
  assertSessionLive: () => Promise<void>;
};

/** The caller must publish its write with the same expected version, even after the backup succeeds. */
export async function saveProjectMutationBackup(input: MutationBackup) {
  const { project, runtimeDir, requestId, sessionId, signal, path } = input;
  signal?.throwIfAborted();
  const protectedPaths = await canonicalCheckpointProtectedPaths(runtimeDir, input.protectedPaths);
  const target = { project, runtimeDir, signal, protectedPaths };
  await requireRegisteredProject(target);
  const rootIdentity = await checkpointRootIdentity(project, runtimeDir, protectedPaths);
  if (input.expectedRootIdentity !== undefined && input.expectedRootIdentity !== rootIdentity)
    throw new Error("project_checkpoint_root_changed");
  const read = await prepareCheckpointFileReads(target, [path]);
  const file = await read(path);
  if (file.kind !== "file") throw new Error("project_checkpoint_file_unavailable");
  if (file.sha256 !== input.expectedSha256 || (input.expectedVersion !== undefined && input.expectedVersion !== file.version))
    throw new Error("project_checkpoint_file_changed");

  const mutationId = randomUUID();
  return saveProjectCheckpoint(runtimeDir, {
    version: 1, id: checkpointId(project.id, sessionId, requestId, mutationId), projectId: project.id,
    rootIdentity, requestId, sessionId, mutationId, createdAt: new Date().toISOString(),
    status: "complete", fileCount: 1, skipped: 0,
    files: [{ kind: "file", path, bytes: file.bytes.toString("base64"), sha256: file.sha256, mode: file.mode }],
  }, async () => {
    signal?.throwIfAborted();
    await input.assertSessionLive();
    await requireRegisteredProject(target);
    if (rootIdentity !== await checkpointRootIdentity(project, runtimeDir, protectedPaths))
      throw new Error("project_checkpoint_root_changed");
    const current = await read(path);
    if (current.kind !== "file" || current.version !== file.version || current.sha256 !== file.sha256)
      throw new Error("project_checkpoint_file_changed");
    signal?.throwIfAborted();
  });
}
