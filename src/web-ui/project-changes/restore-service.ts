import type { WorkspaceIdentity } from "../../runtime/command-sandbox/workspace/contracts.js";
import { verifyDirectory } from "../../runtime/command-sandbox/review/contracts.js";
import { assertOrdinaryWebSession } from "../../runtime/agents/session-association.js";
import { createHmac, randomBytes } from "node:crypto";
import type { CheckpointFile } from "../../runtime/project-checkpoints/contracts.js";
import { canonicalCheckpointProtectedPaths, checkpointRootIdentity, prepareCheckpointFileReads, requireRegisteredProject } from "../../runtime/project-checkpoints/eligibility.js";
import { listProjectCheckpoints, readProjectCheckpoint } from "../../runtime/project-checkpoints/store.js";
import { projectProtectedRuntimePaths } from "../../runtime/projects/protected-paths.js";
import { authorizeProjectChanges, type ProjectChangesEnvironments } from "./access.js";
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

  private async scope(environment: string, session: string) {
    const authority = await authorizeProjectChanges(this.environments, this.defaultEnvironment(), environment, session);
    if (!authority) throw new ProjectChangesError("no_project", "Select a project conversation.", 404);
    const config = this.environments.get(environment).services.config;
    const runtimeDir = config.paths.runtimeDir;
    const protectedPaths = await canonicalCheckpointProtectedPaths(runtimeDir, projectProtectedRuntimePaths(config));
    const scope = { project: authority.project, runtimeDir, protectedPaths };
    if (authority.rootIdentity !== await checkpointRootIdentity(scope.project, scope.runtimeDir, scope.protectedPaths)) stalePreview();
    const assertCurrent = async () => {
      await authority.assertCurrent();
      await assertOrdinaryWebSession(scope.runtimeDir, session);
      await requireRegisteredProject(scope).catch(() => {
        throw new ProjectChangesError("project_restore_project_unavailable", "This project is no longer available.", 409);
      });
    };
    await assertCurrent();
    return { authority: { ...authority, assertCurrent }, scope };
  }

  async list(environment: string, session: string) {
    const { authority, scope } = await this.scope(environment, session);
    const points = await listProjectCheckpoints(scope.runtimeDir, scope.project, session);
    await authority.assertCurrent();
    return points;
  }

  private async point(environment: string, session: string, pointId: string) {
    const { authority, scope } = await this.scope(environment, session);
    const point = await readProjectCheckpoint(scope.runtimeDir, scope.project, session, pointId).catch((error: unknown) => {
      if (error instanceof Error && error.message === "project_checkpoint_unavailable") return null;
      throw error;
    });
    if (!point || point.rootIdentity !== authority.rootIdentity)
      throw new ProjectChangesError("project_restore_point_unavailable", "This restore point is unavailable.", 404);
    const byId = new Map<string, CheckpointFile>(point.files.map(file => [projectFileId(authority.rootIdentity, file.path), file]));
    await authority.assertCurrent();
    return { authority, scope, byId };
  }

  async files(environment: string, session: string, pointId: string) {
    const { byId } = await this.point(environment, session, pointId);
    return Array.from(byId, ([id, file]) => ({ id, path: file.path }));
  }

  private async selection(environment: string, session: string, pointId: string, ids: string[], showPatch: boolean) {
    if (!Array.isArray(ids) || !ids.length || ids.length > 32 || new Set(ids).size !== ids.length) invalidSelection();
    const { authority, scope, byId } = await this.point(environment, session, pointId);
    const revision = createHmac("sha256", this.previewKey).update(JSON.stringify([environment, session, pointId, authority.rootIdentity]));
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

  async preview(environment: string, session: string, pointId: string, ids: string[]) {
    const selection = await this.selection(environment, session, pointId, ids, true);
    return { revision: selection.revision, files: selection.files.map(file => file.view) };
  }

  async apply(environment: string, session: string, pointId: string, ids: string[], revision: string) {
    const selection = await this.selection(environment, session, pointId, ids, false);
    if (selection.revision !== revision) stalePreview();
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
        await commitRestoreTarget(selection.authority.directory, file.saved, fresh.target, created);
        applied.push(id);
      } catch (error) {
        if (!applied.length && error instanceof ProjectChangesError) throw error;
        failed.push(id);
      }
    }
    return { applied, unchanged, failed };
  }
}
