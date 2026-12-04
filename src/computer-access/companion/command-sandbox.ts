import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { PluginCommandSandbox } from "../../plugin-contract/command-sandbox.js";
import { assertPrivateRuntimeAccess } from "../../runtime/local-host/private-access.js";
import { ensurePrivateRuntimeDirectory } from "../../runtime/local-host/private-directory.js";
import { createCommandSandbox } from "../../runtime/command-sandbox/service.js";
import { SystemOperationError } from "../contracts.js";
import { isHostIdentifier } from "./protocol.js";

export async function pairedSandboxDirectories(directory: string, hostId: string, create = false) {
  if (!isHostIdentifier(hostId)) throw new Error("companion_review_unavailable");
  if (create) await ensurePrivateRuntimeDirectory(directory);
  const baseInfo = await lstat(directory);
  if (!baseInfo.isDirectory() || baseInfo.isSymbolicLink()) throw new Error("companion_review_unavailable");
  await assertPrivateRuntimeAccess(directory, baseInfo, "companion_review_unavailable");
  const sandboxDirectory = join(await realpath(directory), "command-sandboxes");
  const owner = join(sandboxDirectory, hostId);
  const workspace = join(owner, "workspace");
  const stateDir = join(owner, "state");
  for (const path of [sandboxDirectory, owner, workspace, stateDir]) {
    if (create) await ensurePrivateRuntimeDirectory(path);
    else {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("companion_review_unavailable");
      await assertPrivateRuntimeAccess(path, info, "companion_review_unavailable");
    }
    if (await realpath(path) !== path) throw new Error("companion_review_unavailable");
  }
  return {workspace, stateDir};
}

/** Companion pairing authorizes an empty workspace for that host, never a path supplied by its peer. */
export function createCompanionCommandSandbox(directory: string, getHostId: () => string | undefined): PluginCommandSandbox {
  return {
    async start(request) {
      const hostId = getHostId();
      if (!isHostIdentifier(hostId) || request.cwd !== ".")
        throw new SystemOperationError("system_sandbox_workspace_unavailable", "This Companion exposes only its empty sandbox workspace at cwd '.'.");
      const {workspace, stateDir} = await pairedSandboxDirectories(directory, hostId, true);
      if ((await readdir(workspace)).length > 0)
        throw new SystemOperationError("system_sandbox_workspace_unavailable", "The Companion sandbox workspace is no longer empty.");
      const sandbox = createCommandSandbox({ agentWorkDir: workspace, workspaceDir: workspace, stateDir }, {companionEmptyWorkspace: true});
      return sandbox.start({ ...request, cwd: workspace });
    },
  };
}
