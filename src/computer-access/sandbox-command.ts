import { confirmedSandboxProjectWrites } from "../plugin-sdk/sandbox-write-receipt.js";
import { finished } from "node:stream/promises";
import type { RuntimeToolPathResolver } from "../capabilities/tool-types.js";
import type { PluginCommandSandbox, SandboxCommandRequest } from "../plugin-contract/command-sandbox.js";
import { SystemOperationError, type SystemProcessResult, type SystemTarget, type SystemTargetId } from "./contracts.js";
import type { SystemProcessCapture } from "./process-capture.js";

/** A sandboxed command never needs a native shell readiness probe. */
export function nativeSandboxTarget(id: SystemTargetId): SystemTarget {
  const os = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : process.platform;
  if (id !== os)
    throw new SystemOperationError("system_sandbox_target_unavailable", "This sandbox can execute only on its own host.");
  return { id, transport: "native", shell: "bash" };
}

export async function runSandboxSystemCommand(
  sandbox: PluginCommandSandbox, request: SandboxCommandRequest,
  capture: SystemProcessCapture, paths?: RuntimeToolPathResolver,
): Promise<SystemProcessResult> {
  const timeout = AbortSignal.timeout(request.timeoutMs);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const interrupted = (): SystemProcessResult => ({
    exitCode: null, stdout: "", stderr: "", status: timeout.aborted ? "timeout" : "aborted", outputTruncated: false,
  });
  if (signal.aborted) throw new SystemOperationError("system_aborted", "The sandbox command was canceled before launch.");
  const child = await sandbox.start({ ...request, signal }, paths).catch((error: unknown) => {
    if (signal.aborted) throw new SystemOperationError(timeout.aborted ? "system_timeout" : "system_aborted", "Sandbox command startup was interrupted.");
    if (error instanceof Error && error.message === "sandbox_setup_busy")
      throw new SystemOperationError(error.message, "Sandbox maintenance is in progress. Retry after it finishes.");
    if (error instanceof Error && error.message === "sandbox_update_verification_pending")
      throw new SystemOperationError(error.message, "The sandbox update still needs verification. Open Plugins on the target computer to finish it.");
    if (error instanceof Error && error.message === "sandbox_helper_update_required")
      throw new SystemOperationError(error.message, "Open Plugins on the target computer and choose Update sandbox before running a terminal command.");
    if (error instanceof Error && error.message === "sandbox_guest_unavailable")
      throw new SystemOperationError(error.message, "Open Plugins on the target computer and check its terminal sandbox status.");
    if (error instanceof Error && /^sandbox_[a-z_]+$/u.test(error.message))
      throw new SystemOperationError(error.message, "The required command sandbox could not start. The command was not dispatched to a host shell.");
    throw error;
  });
  const cancel = () => child.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const streams = Promise.allSettled([
    finished(child.stdout, { writable: false }), finished(child.stderr, { writable: false }),
  ]);
  try {
    capture.attach(child.stdout, child.stderr, cancel);
    if (signal.aborted) cancel();
    const result = await child.completion;
    const closed = await streams;
    const status = result.timedOut || timeout.aborted ? "timeout" : signal.aborted ? "aborted"
      : closed.some(stream => stream.status === "rejected") ? "output_failed" : "completed";
    const appliedFiles = confirmedSandboxProjectWrites(result);
    return { exitCode: result.exitCode, stdout: "", stderr: "", outputTruncated: false, status,
      ...(result.workspace ? {workspace: result.workspace} : {}),
      ...(appliedFiles ? { appliedFiles } : {}),
      ...(result.changeSetId ? { changeSetId: result.changeSetId } : {}) };
  } catch {
    cancel();
    child.stdout.destroy();
    child.stderr.destroy();
    await streams;
    return signal.aborted ? interrupted() : { exitCode: null, stdout: "", stderr: "", status: "output_failed", outputTruncated: true };
  } finally {
    signal.removeEventListener("abort", cancel);
    capture.end();
  }
}
