import { confirmedSandboxProjectWrites } from "../plugin-sdk/sandbox-write-receipt.js";
import { finished } from "node:stream/promises";
import type { RuntimeToolPathResolver } from "../capabilities/tool-types.js";
import type { PluginCommandSandbox, SandboxCommandFailure, SandboxCommandRequest, SandboxExclusion,
  SandboxWorkspaceReceipt } from "../plugin-contract/command-sandbox.js";
import { isSandboxReceiptPath } from "../plugin-contract/sandbox-writeback.js";
import { redactSecretText } from "./security/secret-text.js";
import { SystemOperationError, type SystemProcessResult, type SystemTarget, type SystemTargetId } from "./contracts.js";
import type { SystemProcessCapture } from "./process-capture.js";

const exportLabels: Partial<Record<SandboxExclusion["reason"], string>> = {
  binary: "a binary file", unsupportedName: "an entry with an unsupported name", oversized: "a file over the size limit",
  protected: "a protected entry", linked: "a linked entry", special: "a special entry", dependencyTree: "a dependency folder",
};

function isExportReason(reason: unknown): reason is SandboxExclusion["reason"] {
  return typeof reason === "string" && Object.hasOwn(exportLabels, reason);
}

// Keep only host-screened export observations. A rejection cannot attest to any writes.
function withheldWorkspace(error: unknown): SandboxWorkspaceReceipt | undefined {
  if (!(error instanceof Error) || error.message !== "sandbox_sync_destination_omitted") return;
  const workspace = (error as SandboxCommandFailure).workspace;
  if (!workspace) return;
  const {includedFiles, excludedInputs, excludedOutputs, exclusions} = workspace;
  if (![includedFiles, excludedInputs, excludedOutputs].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 24_000) || !excludedOutputs) return;
  const counts = {includedFiles, excludedInputs, excludedOutputs};
  if (!Array.isArray(exclusions) || exclusions.length > 18) return counts;
  const outputs: SandboxExclusion[] = [];
  let remaining = excludedOutputs;
  for (const item of exclusions) {
    if (item?.stage !== "export") continue;
    const {reason, count, paths} = item;
    if (!isExportReason(reason) || !Number.isSafeInteger(count) || count < 1 || count > remaining ||
        outputs.some(entry => entry.reason === reason)) return counts;
    const path = Array.isArray(paths) && ["oversized", "binary", "unsupportedName"].includes(reason) ? paths[0] : undefined;
    const safe = isSandboxReceiptPath(path) && !/[\p{Cc}\p{Cf}]/u.test(path) &&
      !path.split("/").some(part => part.startsWith(".")) && redactSecretText(path) === path;
    outputs.push({stage: "export", reason, count, ...(safe ? {paths: [path]} : {})});
    remaining -= count;
  }
  return remaining ? counts : {...counts, exclusions: outputs};
}

export function failedSandboxExport(result: SystemProcessResult): string | undefined {
  if (result.status !== "output_failed" || result.exitCode !== null || !result.workspace?.excludedOutputs ||
      result.appliedFiles || result.changeSetId || result.workspace.directoriesChanged || result.workspace.fileReceiptId) return;
  const outputs = result.workspace.exclusions?.filter(item => item.stage === "export") ?? [];
  const item = outputs.find(entry => entry.paths?.length) ?? outputs.find(entry => entry.reason !== "dependencyTree") ?? outputs[0];
  const name = item?.paths?.[0];
  const description = item && isExportReason(item.reason) ? exportLabels[item.reason] : "all outputs";
  return `The sandbox could not export ${description}${name ? " (" + JSON.stringify(name) + ")" : ""}. ` +
    "No changes to the original files were confirmed. Command output describes the isolated copy.";
}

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
  } catch (error) {
    cancel();
    child.stdout.destroy();
    child.stderr.destroy();
    await streams;
    if (signal.aborted) return interrupted();
    const workspace = withheldWorkspace(error);
    return { exitCode: null, stdout: "", stderr: "", status: "output_failed", outputTruncated: true,
      ...(workspace ? {workspace} : {}) };
  } finally {
    signal.removeEventListener("abort", cancel);
    capture.end();
  }
}
