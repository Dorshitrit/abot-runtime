import type {
  PluginCommandSandbox,
  RuntimeToolPathResolver,
  SandboxCommandProcess,
  SandboxCommandRequest,
  SandboxCommandResult,
} from "../../../src/plugin-sdk/index.js";
import { ExecPluginError, ExecStdinError } from "./errors.js";
import { sandboxFileLimitMessage } from "./sandbox-diagnostics.js";
import { execInputFailed, spawnExecShell, killExecProcessTree } from "./shell-process.js";

/** The process manager owns output and timeouts for either execution route. */
export async function startCommandProcess(
  request: SandboxCommandRequest,
  sandbox?: PluginCommandSandbox,
  pathResolver?: RuntimeToolPathResolver,
): Promise<SandboxCommandProcess> {
  if (sandbox) {
    try {
      return await sandbox.start(request, pathResolver);
    } catch (error) {
      if (request.signal?.aborted &&
          (error === request.signal.reason || (error instanceof Error && error.name === "AbortError")))
        throw new ExecPluginError("exec_aborted", "The exec request was aborted before starting.");
      if (error instanceof Error && error.message === "sandbox_preparation_busy")
        throw new ExecPluginError("exec_sandbox_busy", "The sandbox is at capacity. This command did not start.");
      if (error instanceof Error && error.message === "sandbox_setup_busy")
        throw new ExecPluginError("exec_sandbox_busy", "Sandbox maintenance is in progress. Retry after it finishes.");
      if (error instanceof Error && error.message === "sandbox_update_verification_pending")
        throw new ExecPluginError("exec_sandbox_update_required", "The sandbox update still needs verification. Open Plugins on the target computer to finish it.");
      if (error instanceof Error && error.message === "sandbox_helper_update_required")
        throw new ExecPluginError("exec_sandbox_update_required", "Open Plugins on the target computer and choose Update sandbox before running a terminal command.");
      if (error instanceof Error && error.message === "sandbox_guest_unavailable")
        throw new ExecPluginError("exec_sandbox_unavailable", "Open Plugins on the target computer and check its terminal sandbox status.");
      if (error instanceof Error && error.message === "sandbox_workspace_file_limit")
        throw new ExecPluginError("exec_sandbox_start_failed", sandboxFileLimitMessage(error));
      if (error instanceof Error && error.message === "sandbox_workspace_cwd_unavailable")
        throw new ExecPluginError(
          "exec_cwd_inaccessible",
          "The command did not start. The selected cwd is unavailable in the sandbox. To create a directory, use an existing parent as cwd.",
        );
      throw new ExecPluginError(
        "exec_sandbox_start_failed",
        "The runtime could not start this command in the sandbox.",
      );
    }
  }
  try {
    const child = spawnExecShell(request.command, request.cwd, request.stdin);
    const completion = new Promise<SandboxCommandResult>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (exitCode) => {
        if (request.stdin !== undefined && execInputFailed(child.stdin?.errored))
          return reject(new ExecStdinError());
        resolve({ exitCode });
      });
    });
    return {
      stdout: child.stdout,
      stderr: child.stderr,
      completion,
      cancel: () => killExecProcessTree(child),
    };
  } catch {
    throw new ExecPluginError(
      "exec_spawn_failed",
      "The runtime could not start the configured non-interactive shell.",
    );
  }
}
