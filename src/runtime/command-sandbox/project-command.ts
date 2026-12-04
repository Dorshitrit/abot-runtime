import { dirname } from "node:path";
import { runtimeProjectRepository } from "../projects/repository.js";
import { realpath } from "node:fs/promises";
import type { ResolvedRuntimeToolPath } from "../../capabilities/tool-types.js";
import type { GuestChange } from "./bridge/changes.js";
import { persistAndApplySandboxChanges, saveSandboxChanges } from "./review/store.js";
import { stageSandboxWorkspace } from "./workspace/stage.js";
import { isWithin } from "./workspace/policy.js";
import type { CommandSandboxDirectories } from "./service.js";
import type { SandboxProjectIdentity } from "./request-authority.js";

export type CommandProjectTarget = ResolvedRuntimeToolPath & {projectIdentity?: SandboxProjectIdentity};

export async function prepareCommandProject(target: CommandProjectTarget, host: CommandSandboxDirectories,
  scratch: string, automatic: boolean, signal: AbortSignal) {
  const expected = target.projectIdentity;
  if (automatic && !expected) throw new Error("sandbox_project_source_changed");
  const source = await realpath(target.rootPath);
  const exclusions = [...(host.protectedPaths ?? [])];
  if (host.runtimeStateRoot) {
    const state = await realpath(host.runtimeStateRoot);
    if (isWithin(state, source)) throw new Error("sandbox_workspace_protected_root");
    exclusions.push(state);
  }
  const relativeCwd = target.relativePath.replaceAll("\\", "/") || ".";
  const workspace = await stageSandboxWorkspace({sourceRoot: source, relativeCwd, scratchParent: scratch,
    stateDir: host.stateDir, signal, protectedPaths: exclusions, selectedProject: expected});

  async function save(output: readonly GuestChange[], signal: AbortSignal) {
    const changes = output.map(change => ({...change, before: workspace.baseline.files.get(change.path)?.text ?? null}));
    if (!automatic) return {changeSetId: await saveSandboxChanges(host.stateDir, source, workspace.baseline, changes)};
    const projects = await runtimeProjectRepository(dirname(host.stateDir)).list();
    if (!expected || !projects.some(p => p.id === expected.id && p.directory === expected.directory))
      throw new Error("sandbox_project_source_changed");
    const appliedPaths = new Set<string>();
    const result = await persistAndApplySandboxChanges(host.stateDir, source, workspace.baseline, changes, signal, appliedPaths);
    return {appliedPaths, ...(result.changeSetId ? {changeSetId: result.changeSetId} : {}),
      ...(result.applied ? {appliedFiles: result.applied} : {})};
  }
  return {workspace, save, relativeCwd, excludedInputs: Object.values(workspace.receipt.omitted).reduce((a, b) => a+b, 0)};
}
