import { withWindowsCommandAccess } from "../local-host/windows-command-access.js";
import type { PluginCommandSandbox, SandboxCommandRequest } from "../../plugin-contract/command-sandbox.js";
import { createRuntimeToolPathResolver } from "../capabilities/runtime-target-path.js";
import { resolveSandboxRequest } from "./request-authority.js";
import { isSandboxStdin } from "./standard-input.js";
import { startIsolatedCommand } from "./start.js";

export type CommandSandboxDirectories = Readonly<{
  agentWorkDir: string;
  workspaceDir: string;
  stateDir: string;
  runtimeStateRoot?: string;
  protectedPaths?: readonly string[];
}>;

/** The server chooses the workspace and execution policy independently of tool approval. */
export function createCommandSandbox(
  directories: CommandSandboxDirectories, options: {companionEmptyWorkspace?: true} = {},
): PluginCommandSandbox {
  const start: PluginCommandSandbox["start"] = async (command, paths) => {
    if (paths) {
      const authority = await resolveSandboxRequest(paths, directories.stateDir, command.cwd);
      const signal = command.signal ? AbortSignal.any([command.signal, authority.signal]) : authority.signal;
      signal.throwIfAborted();
      if (authority.kind === "project")
        return startIsolatedCommand({...command, signal}, authority.target, directories, authority.writeback, authority.sessionId, authority.assertSessionLive, authority.requestId);
      return startIsolatedCommand({...command, cwd: authority.cwd, signal}, undefined, directories, undefined,
        authority.sessionId, authority.assertSessionLive, authority.requestId);
    }
    if (options.companionEmptyWorkspace && command.cwd === directories.agentWorkDir) {
      // Pairing supplies this verified empty directory. It has no local project authority.
      const target = createRuntimeToolPathResolver({agentWorkDir: directories.agentWorkDir})
        .resolve(".", {allowedLocations: ["agent_work"]});
      return startIsolatedCommand(command, target, directories, "review");
    }
    if (command.cwd !== ".") throw new Error("sandbox_request_authority_unavailable");
    return startIsolatedCommand(command, undefined, directories);
  };
  return Object.freeze<PluginCommandSandbox>({
    async start(request, paths) {
      const command = captureCommand(request);
      return withWindowsCommandAccess(() => start(command, paths), command.signal, child => child.completion);
    },
  });
}

function captureCommand(request: SandboxCommandRequest): SandboxCommandRequest {
  request.signal?.throwIfAborted();
  if (typeof request.command !== "string" || !request.command.trim() ||
      request.command.includes("\0") || Buffer.byteLength(request.command) > 128 * 1024)
    throw new Error("sandbox_command_invalid");
  const stdin = request.stdin;
  if (stdin !== undefined && !isSandboxStdin(stdin)) throw new Error("sandbox_stdin_invalid");
  if (!Number.isSafeInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 3_600_000)
    throw new Error("sandbox_timeout_invalid");
  return Object.freeze({
    command: request.command,
    ...(stdin !== undefined ? {stdin} : {}),
    cwd: request.cwd,
    timeoutMs: request.timeoutMs,
    signal: request.signal,
  });
}
