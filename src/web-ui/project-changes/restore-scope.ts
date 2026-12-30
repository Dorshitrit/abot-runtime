import { assertOrdinaryWebSession, ownsAgentWebSession } from "../../runtime/agents/session-association.js";
import { captureAgentWorkSource, type AgentWorkSourceIdentity } from "../../runtime/command-sandbox/agent-work-source.js";
import type { CheckpointTarget } from "../../runtime/project-checkpoints/contracts.js";
import { canonicalCheckpointProtectedPaths, checkpointRootIdentity, requireRegisteredProject } from "../../runtime/project-checkpoints/eligibility.js";
import { workFolderTarget, workFolderRootIdentity } from "../../runtime/project-checkpoints/work-folder.js";
import { projectProtectedRuntimePaths } from "../../runtime/projects/protected-paths.js";
import { authorizeChangesSession, projectChangesForSession, type ProjectChangesEnvironments } from "./access.js";
import { ProjectChangesError } from "./contracts.js";

type RestoreAccess = {
  scope: CheckpointTarget;
  authority: {
    directory: string;
    rootIdentity: string;
    workFolder?: AgentWorkSourceIdentity;
    assertCurrent(): Promise<void>;
  };
};

function unavailable(): never {
  throw new ProjectChangesError("restore_scope_unavailable", "This conversation or work folder is unavailable.", 404);
}

/** Only the local session owner can resolve a restore target. No client-supplied path is accepted. */
export async function authorizeRestore(environments: ProjectChangesEnvironments, defaultEnvironment: string,
  environmentId: string, sessionId: string, agentId?: string): Promise<RestoreAccess> {
  const access = await authorizeChangesSession(environments, defaultEnvironment, environmentId, sessionId);
  const {environment, session, isCurrent} = access;
  if (session.id !== sessionId) unavailable();
  const {config, sessions} = environment.services;
  const {runtimeDir, agentWorkDir} = config.paths;

  async function assertOwner() {
    if (agentId === undefined) return assertOrdinaryWebSession(runtimeDir, sessionId);
    // The Agent owns the session. Its immutable session binding selects the restore directory.
    if (!await ownsAgentWebSession(runtimeDir, agentId, sessionId)) unavailable();
  }
  await assertOwner();
  const protectedPaths = await canonicalCheckpointProtectedPaths(runtimeDir, projectProtectedRuntimePaths(config));
  const projectAccess = await projectChangesForSession(access);
  if (projectAccess) {
    const scope = {project: projectAccess.project, runtimeDir, protectedPaths};
    if (projectAccess.rootIdentity !== await checkpointRootIdentity(scope.project, runtimeDir, protectedPaths)) unavailable();
    const assertCurrent = async () => {
      await projectAccess.assertCurrent();
      await assertOwner();
      await requireRegisteredProject(scope).catch(() => {
        throw new ProjectChangesError("project_restore_project_unavailable", "This project is no longer available.", 409);
      });
    };
    await assertCurrent();
    return {authority: {...projectAccess, assertCurrent}, scope};
  }

  const source = await captureAgentWorkSource(agentWorkDir);
  if (!source) unavailable();
  const scope = workFolderTarget(runtimeDir, source, protectedPaths);
  const rootIdentity = await workFolderRootIdentity(scope);
  async function assertCurrent() {
    if (!isCurrent()) unavailable();
    const current = await sessions.getSessionById(sessionId);
    if (!current || current.id !== sessionId || current.project) unavailable();
    await assertOwner();
    if (config.paths.agentWorkDir !== agentWorkDir || rootIdentity !== await workFolderRootIdentity(scope)) unavailable();
    if (!isCurrent()) unavailable();
  }
  await assertCurrent();
  return {authority: {directory: source.directory, rootIdentity, workFolder: source, assertCurrent}, scope};
}
