import { lstat } from "node:fs/promises";
import { join, posix } from "node:path";
import { checkpointLimits } from "../../project-checkpoints/contracts.js";
import { saveWorkFolderCheckpoint } from "../../project-checkpoints/work-folder.js";
import type { AgentWorkSourceIdentity } from "../agent-work-source.js";
import type { GuestChange } from "../bridge/changes.js";
import { verifyDirectory } from "../review/contracts.js";
import { capturedIdentity, sameWorkspaceIdentity, type WorkspaceBaseline, type WorkspaceBaselineFile } from "./contracts.js";

export type WorkFolderWriteback = Readonly<{
  runtimeDir: string;
  source: AgentWorkSourceIdentity;
  sessionId?: string;
  requestId?: string;
  protectedPaths?: readonly string[];
  assertSessionLive?: () => Promise<void>;
}>;

function checkpointFailure(error: unknown): Error {
  const code = error instanceof Error ? error.message : undefined;
  if (code === "project_checkpoint_file_changed" || code === "project_checkpoint_root_changed")
    return new Error("sandbox_sync_original_changed");
  if (code === "project_checkpoint_limit") return new Error("sandbox_sync_checkpoint_limit");
  return new Error("sandbox_sync_checkpoint_unavailable");
}

// Check the whole batch before publishing even a new directory. For a new nested file, the
// first missing component must still be absent. A case-only rename can alias its own source.
async function verifyBatch(root: string, baseline: WorkspaceBaseline, changes: readonly GuestChange[], signal: AbortSignal) {
  for (const {path, renamedFrom} of changes) {
    signal.throwIfAborted();
    let name = path;
    let parent = posix.dirname(name);
    while (parent !== "." && !baseline.directories.has(parent)) {
      name = parent;
      parent = posix.dirname(name);
    }
    const directory = parent === "." ? baseline.rootIdentity : baseline.directories.get(parent)!;
    const expected = baseline.files.get(path);
    try {
      await verifyDirectory(join(root, parent), directory);
      const current = await lstat(join(root, name), {bigint: true}).catch(error => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!expected && !current) continue;
      const original = expected ?? (renamedFrom && baseline.files.get(renamedFrom));
      if (current?.isFile() && original && sameWorkspaceIdentity(capturedIdentity(current), original)) continue;
    } catch { /* A path which cannot be verified is unsafe to publish. */ }
    throw new Error("sandbox_sync_original_changed");
  }
}

/** Every move has a deletion row for its source. An existing destination needs its own original too. */
export async function checkpointWorkFolderChanges(owner: WorkFolderWriteback, baseline: WorkspaceBaseline,
  changes: readonly GuestChange[], signal: AbortSignal) {
  const originals = new Map<string, WorkspaceBaselineFile>();
  const {sessionId, requestId, source} = owner;
  for (const {path, after, renamedFrom} of changes) {
    const original = baseline.files.get(path);
    if (original) originals.set(path, original);
    if (!original && !renamedFrom) continue;
    if (original && original.size > checkpointLimits.fileBytes) throw new Error("sandbox_sync_checkpoint_limit");
    if (after !== null && Buffer.byteLength(after) > checkpointLimits.fileBytes) throw new Error("sandbox_sync_checkpoint_limit");
  }
  if (!originals.size) return;
  if (!sessionId || !requestId || source.directory !== baseline.trustedAgentWorkRoot)
    throw new Error("sandbox_sync_checkpoint_unavailable");
  await verifyBatch(source.directory, baseline, changes, signal);
  try {
    await saveWorkFolderCheckpoint({...owner, sessionId, requestId, signal, originals});
    await owner.assertSessionLive?.();
  } catch (error) {
    signal.throwIfAborted();
    throw checkpointFailure(error);
  }
  // The store can wait for another writer.
  await verifyBatch(source.directory, baseline, changes, signal);
}
