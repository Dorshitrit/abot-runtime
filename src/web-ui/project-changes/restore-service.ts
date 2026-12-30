import type { WorkspaceIdentity } from "../../runtime/command-sandbox/workspace/contracts.js";
import { verifyDirectory } from "../../runtime/command-sandbox/review/contracts.js";
import { tryClaimRestoreFolder } from "../../runtime/command-sandbox/source-queue.js";
import { createHmac, randomBytes } from "node:crypto";
import type { CheckpointFile } from "../../runtime/project-checkpoints/contracts.js";
import { prepareCheckpointFileReads } from "../../runtime/project-checkpoints/eligibility.js";
import { listProjectCheckpoints, readProjectCheckpoint } from "../../runtime/project-checkpoints/store.js";
import { listWorkFolderCheckpoints, readWorkFolderCheckpoint } from "../../runtime/project-checkpoints/work-folder.js";
import type { ProjectChangesEnvironments } from "./access.js";
import { authorizeRestore } from "./restore-scope.js";
import { ProjectChangesError } from "./contracts.js";
import { projectFileId } from "./file-state.js";
import { directoryBinding, commitRestoreTarget } from "./restore-file.js";
import { observeRestoreFile, type ObservedRestoreFile } from "./restore-preview.js";

export type { RestorePreviewFile } from "./restore-preview.js";
export type { CheckpointSummary } from "../../runtime/project-checkpoints/contracts.js";

function invalidSelection(): never {
  throw new ProjectChangesError("project_restore_selection_invalid", "Select up to 32 files from this restore point.");
}
function stalePreview(): never {
  throw new ProjectChangesError("project_restore_stale", "The selected files changed. Preview them again before restoring.", 409);
}

/** An earlier selected file may have recreated a missing parent in this same apply. */
async function stillMatchesConfirmation(before: ObservedRestoreFile, after: ObservedRestoreFile, created: Map<string, WorkspaceIdentity>) {
  if (before.view.action !== after.view.action) return false;
  if (before.version === after.version) return true;
  if (before.view.action !== "create" || !before.target || !after.target) return false;
  const restoredParent = created.get(after.target.anchor);
  if (!restoredParent || JSON.stringify(directoryBinding(restoredParent)) !== JSON.stringify(directoryBinding(after.target.parent))) return false;
  await verifyDirectory(before.target.anchor, before.target.parent);
  return true;
}

export class ProjectRestoreService {
  private readonly previewKey = randomBytes(32);
  constructor(private readonly environments: ProjectChangesEnvironments, private readonly defaultEnvironment: () => string) {}

  async list(environment: string, session: string, agentId?: string) {
    const { authority, scope } = await authorizeRestore(this.environments, this.defaultEnvironment(), environment, session, agentId);
    const points = authority.workFolder
      ? await listWorkFolderCheckpoints(scope, session)
      : await listProjectCheckpoints(scope.runtimeDir, scope.project, session);
    await authority.assertCurrent();
    return points;
  }

  private async point(environment: string, session: string, pointId: string, agentId?: string) {
    const { authority, scope } = await authorizeRestore(this.environments, this.defaultEnvironment(), environment, session, agentId);
    const read = authority.workFolder
      ? readWorkFolderCheckpoint(scope, session, pointId)
      : readProjectCheckpoint(scope.runtimeDir, scope.project, session, pointId);
    const point = await read.catch((error: unknown) => {
      if (error instanceof Error && error.message === "project_checkpoint_unavailable") return null;
      throw error;
    });
    if (!point || point.rootIdentity !== authority.rootIdentity)
      throw new ProjectChangesError("project_restore_point_unavailable", "This restore point is unavailable.", 404);
    const byId = new Map<string, CheckpointFile>(point.files.map(file => [projectFileId(authority.rootIdentity, file.path), file]));
    await authority.assertCurrent();
    return { authority, scope, byId };
  }

  async files(environment: string, session: string, pointId: string, agentId?: string) {
    const { byId } = await this.point(environment, session, pointId, agentId);
    return Array.from(byId, ([id, file]) => ({ id, path: file.path }));
  }

  private async selection(environment: string, session: string, pointId: string, ids: string[], showPatch: boolean, agentId?: string) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 32 || new Set(ids).size !== ids.length) invalidSelection();
    const { authority, scope, byId } = await this.point(environment, session, pointId, agentId);
    const revision = createHmac("sha256", this.previewKey).update(JSON.stringify([environment, session, agentId, pointId, authority.rootIdentity]));
    const selected = [...ids].sort().map(id => ({id, saved: byId.get(id) ?? invalidSelection()}));
    const read = await prepareCheckpointFileReads(scope, selected.map(({saved}) => saved.path)).catch(() => undefined);
    const files = [];
    for (const {id, saved} of selected) {
      const file = await observeRestoreFile(scope, saved, id, showPatch, read);
      revision.update(JSON.stringify([id, file.version, file.view.action, saved.kind === "file" ? saved.sha256 : null]));
      files.push(file);
    }
    await authority.assertCurrent();
    return { authority, scope, files, revision: revision.digest("hex") };
  }

  async preview(environment: string, session: string, pointId: string, ids: string[], agentId?: string) {
    const selection = await this.selection(environment, session, pointId, ids, true, agentId);
    return { revision: selection.revision, files: selection.files.map(file => file.view) };
  }

  async apply(environment: string, session: string, pointId: string, ids: string[], revision: string, agentId?: string) {
    const selection = await this.selection(environment, session, pointId, ids, false, agentId);
    if (selection.revision !== revision) stalePreview();
    const folder = selection.authority.workFolder;
    if (!folder) return this.commit(selection);
    const release = await tryClaimRestoreFolder(folder);
    if (!release) throw new ProjectChangesError("restore_folder_busy", "Wait for the command to finish and preview again.", 409);
    try { return await this.commit(selection); }
    finally { await release(); }
  }

  private async commit(selection: Awaited<ReturnType<ProjectRestoreService["selection"]>>) {
    const applied: string[] = [], unchanged: string[] = [], failed: string[] = [];
    const created = new Map<string, WorkspaceIdentity>();
    for (const file of selection.files) {
      const id = file.view.id;
      try {
        await selection.authority.assertCurrent();
        const fresh = await observeRestoreFile(selection.scope, file.saved, id, false);
        if (!await stillMatchesConfirmation(file, fresh, created)) {
          if (!applied.length) stalePreview();
          failed.push(id);
          continue;
        }
        if (fresh.view.action === "unchanged") { unchanged.push(id); continue; }
        if (!fresh.target) { failed.push(id); continue; }
        await selection.authority.assertCurrent();
        await commitRestoreTarget(selection.authority.directory, file.saved, fresh.target, created,
          selection.authority.workFolder ? selection.authority.assertCurrent : undefined);
        applied.push(id);
      } catch (error) {
        if (!applied.length && error instanceof ProjectChangesError) throw error;
        failed.push(id);
      }
    }
    return { applied, unchanged, failed };
  }
}
