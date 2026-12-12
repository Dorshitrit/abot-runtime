import { lstat } from "node:fs/promises";
import { readProjectFileState } from "../../shared/project-files/file-state.js";
import { indexMatchesFile, type ProjectMetadata } from "../../shared/project-files/git-metadata.js";
import { checkpointLimits, type CheckpointFile, type CheckpointTarget } from "./contracts.js";
import { canonicalCheckpointProtectedPaths, requireRegisteredProject, checkpointGit, checkpointPathAllowed, checkpointRootIdentity, ignoredCheckpointPaths, readEligibleCheckpointFile } from "./eligibility.js";
import { checkpointInventory, hasUnsupportedGitAncestor } from "./inventory.js";
import { checkpointId, listProjectCheckpoints, saveProjectCheckpoint } from "./store.js";

type CaptureInput = CheckpointTarget & {sessionId: string; requestId: string; assertSessionLive?: () => Promise<void>};
async function prioritizedPaths(
  target: CheckpointTarget, paths: string[], metadata: ProjectMetadata, indexMtime: bigint | null, deadline: number,
) {
  const dirty: string[] = [], clean: string[] = [];
  const root = target.project.directory;
  const device = (await lstat(root, {bigint: true})).dev;
  for (let start = 0; start < paths.length && Date.now() < deadline; start += 32) {
    target.signal?.throwIfAborted();
    const pathsInBatch = paths.slice(start, start + 32);
    const status = await Promise.all(pathsInBatch.map(async path => {
      const state = await readProjectFileState(root, path, device).catch(() => undefined);
      if (!state || state.kind === "unsupported") return "skip";
      const head = metadata.tree.get(path);
      const index = metadata.index.get(path);
      if (!head || !index || head.oid !== index.oid || head.mode !== index.mode) return "dirty";
      return indexMatchesFile(index, state, indexMtime) ? "clean" : "dirty";
    }));
    pathsInBatch.forEach((path, position) => {
      if (status[position] === "dirty") dirty.push(path);
      if (status[position] === "clean") clean.push(path);
    });
  }
  return [...dirty, ...clean];
}

export async function captureProjectCheckpoint(input: CaptureInput) {
  const timeout = AbortSignal.timeout(checkpointLimits.scanMs);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  const protectedPaths = await canonicalCheckpointProtectedPaths(input.runtimeDir, input.protectedPaths);
  const target = {...input, signal, protectedPaths};
  const deadline = Date.now() + checkpointLimits.scanMs;
  await requireRegisteredProject(target);
  const rootIdentity = await checkpointRootIdentity(target.project, target.runtimeDir, protectedPaths);
  const git = await checkpointGit(target);
  if (!git) return null;
  const id = checkpointId(input.project.id, input.sessionId, input.requestId);
  const existing = (await listProjectCheckpoints(input.runtimeDir, input.project, input.sessionId)).find(point => point.id === id);
  if (existing) return existing;
  const createdAt = new Date().toISOString();
  const {metadata, indexMtime} = await checkpointInventory(git, target.project.directory);
  const candidates = metadata.paths.filter(path => checkpointPathAllowed(target, path) && !hasUnsupportedGitAncestor(metadata, path));
  const prioritized = await prioritizedPaths(target, candidates, metadata, indexMtime, deadline - 6000);
  const ignored = await ignoredCheckpointPaths(git, prioritized);
  const paths = prioritized.filter(path => !ignored.has(path));
  const captured: {file: CheckpointFile; version: string}[] = [];
  let remaining: number = checkpointLimits.pointBytes;
  for (const path of paths) {
    if (captured.length >= checkpointLimits.files || Date.now() >= deadline - 3000) break;
    signal.throwIfAborted();
    const file = await readEligibleCheckpointFile(target, path, Math.min(remaining, checkpointLimits.fileBytes)).catch(() => undefined);
    if (!file || file.kind === "skipped") continue;
    if (file.kind === "missing") {
      if (metadata.tree.has(path) || metadata.index.has(path)) captured.push({file: {kind: "missing", path}, version: file.version});
      continue;
    }
    remaining -= file.bytes.length;
    captured.push({file: {kind: "file", path, mode: file.mode, bytes: file.bytes.toString("base64"), sha256: file.sha256}, version: file.version});
  }
  const finalIgnore = await ignoredCheckpointPaths(git, captured.map(item => item.file.path));
  const files: CheckpointFile[] = [];
  for (let start = 0; start < captured.length; start += 32) {
    signal.throwIfAborted();
    const batch = captured.slice(start, start + 32);
    const current = await Promise.all(batch.map(({file}) => readProjectFileState(target.project.directory, file.path).catch(() => undefined)));
    batch.forEach(({file, version}, position) => {
      if (!finalIgnore.has(file.path) && current[position]?.version === version) files.push(file);
    });
  }
  await requireRegisteredProject(target);
  if (rootIdentity !== await checkpointRootIdentity(target.project, target.runtimeDir, protectedPaths)) throw new Error("project_checkpoint_root_changed");
  signal.throwIfAborted();
  const skipped = metadata.paths.length - files.length;
  return saveProjectCheckpoint(input.runtimeDir, {
    version: 1, id, projectId: input.project.id, rootIdentity, sessionId: input.sessionId, requestId: input.requestId, createdAt,
    status: skipped ? "partial" : "complete", skipped, files, fileCount: files.length,
  }, input.assertSessionLive);
}
