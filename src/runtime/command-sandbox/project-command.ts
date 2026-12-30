import type { SandboxCommandResult, SandboxWorkspaceReceipt } from "../../plugin-contract/command-sandbox.js";
import { dirname } from "node:path";
import { runtimeProjectRepository } from "../projects/repository.js";
import { realpath } from "node:fs/promises";
import type { ResolvedRuntimeToolPath } from "../../capabilities/tool-types.js";
import type { DirectoryChanges, GuestChange } from "./bridge/changes.js";
import { syncWorkspace } from "./workspace/sync-files.js";
import { saveSandboxReviewWithReceipt } from "./review/store.js";
import { stageSandboxWorkspace } from "./workspace/stage.js";
import { isWithin } from "./workspace/policy.js";
import type { CommandSandboxDirectories } from "./service.js";
import type { SandboxProjectIdentity } from "./request-authority.js";
import { isAgentWorkSource, isConfiguredAgentWorkSource } from "./agent-work-source.js";

export type CommandProjectTarget = ResolvedRuntimeToolPath & {projectIdentity?: SandboxProjectIdentity};

export type SandboxChangeDelivery = Pick<SandboxCommandResult, "appliedFiles" | "changeSetId"> & {
  appliedPaths?: Set<string>;
  directoriesChanged?: true;
  fileVersions?: Map<string, string>;
  remainingChanges?: SandboxWorkspaceReceipt["remainingChanges"];
};

/** Automatic writeback needs a source that is still authorized: the configured agent work folder or a catalog project. */
async function isCurrentWritebackSource(expected: SandboxProjectIdentity | undefined, host: CommandSandboxDirectories) {
  if (!expected) return false;
  if (isAgentWorkSource(expected)) return isConfiguredAgentWorkSource(expected, host.agentWorkDir);
  const projects = await runtimeProjectRepository(dirname(host.stateDir)).list();
  return projects.some(project => project.id === expected.id && project.directory === expected.directory);
}

export async function prepareCommandProject(target: CommandProjectTarget, host: CommandSandboxDirectories,
  scratch: string, automatic: boolean, signal: AbortSignal,
  request?: {sessionId?: string; requestId?: string; assertSessionLive?: () => Promise<void>}) {
  const expected = target.projectIdentity;
  if (automatic && !expected) throw new Error("sandbox_project_source_changed");
  const source = await realpath(target.rootPath);
  const sourceIsAgentWork = await isConfiguredAgentWorkSource(expected, host.agentWorkDir);
  const protectedPaths = [...(host.protectedPaths ?? [])];
  if (host.runtimeStateRoot) {
    const state = await realpath(host.runtimeStateRoot);
    const sourceInsideRuntimeState = isWithin(state, source);
    // The default agent work folder lives inside runtime state; only that configured folder may be a source there.
    if (sourceInsideRuntimeState && !sourceIsAgentWork) throw new Error("sandbox_workspace_protected_root");
    if (!sourceInsideRuntimeState) protectedPaths.push(state);
  }
  const relativeCwd = target.relativePath.replaceAll("\\", "/") || ".";
  const workspace = await stageSandboxWorkspace({sourceRoot: source, relativeCwd, scratchParent: scratch,
    stateDir: host.stateDir, signal, protectedPaths, selectedProject: expected,
    ...(sourceIsAgentWork ? {trustedAgentWorkRoot: source} : {})});
  async function save(output: readonly GuestChange[], signal: AbortSignal, directories?: DirectoryChanges): Promise<SandboxChangeDelivery> {
    if (!automatic) {
      const changes = output.map(change => ({...change, before: workspace.baseline.files.get(change.path)?.text ?? null}));
      const backup = expected && !isAgentWorkSource(expected) && request?.sessionId && request.requestId
        ? {owner: {projectId: expected.id, sessionId: request.sessionId, requestId: request.requestId}} : undefined;
      return saveSandboxReviewWithReceipt(host.stateDir, source, workspace.baseline, changes, backup);
    }
    if (!await isCurrentWritebackSource(expected, host)) throw new Error("sandbox_project_source_changed");
    await request?.assertSessionLive?.();
    const workFolder = isAgentWorkSource(expected) ? {
      ...request, source: expected, runtimeDir: dirname(host.stateDir), protectedPaths: host.protectedPaths,
    } : undefined;
    const {appliedPaths, directoriesChanged} = await syncWorkspace(source, workspace.baseline, output, directories, scratch, signal, workFolder);
    return {appliedPaths, ...(appliedPaths.size ? {appliedFiles: appliedPaths.size} : {}),
      ...(directoriesChanged ? {directoriesChanged: true} : {})};
  }
  const {exclusions} = workspace.receipt;
  return {workspace, save, relativeCwd, exclusions, excludedInputs: exclusions.reduce((sum, entry) => sum + entry.count, 0)};
}
