import { join } from "node:path";
import { deliverPluginTextResult, failureResult, projectSandboxWriteReceipt, readBoundedInteger, type RuntimePluginLoadContext, type SandboxCommandRequest,
  type PluginCommandSandbox, type ToolExecutionContext, type ToolImplementationOutput } from "../../../src/plugin-sdk/index.js";
import { workFolderFailureMessage } from "../../../src/plugin-sdk/work-folder-writeback.js";
import { buildSystemProcessResult, runSandboxSystemCommand, runSystemProcess, type SystemCommandOutputFactory, type SystemProcessCapture,
  type SystemProcessResult, type SystemTarget } from "../../../src/plugin-sdk/computer-access.js";
import { createSystemOutputCapture, type SystemOutputReceipt } from "../../../src/plugin-sdk/computer-access.js";
import { DEFAULT_SYSTEM_OUTPUT_RETENTION_MS } from "../../../src/plugin-sdk/computer-access.js";
import { localCommandSummary, withCommandStreams } from "./command-output-presentation.js";
import { redactSecretText } from "./security/secret-text.js";
import { ensureWindowsOutputDirectory } from "./security/windows-output-directory.js";
import { scheduleLocalSystemOutputCleanup } from "./local-command-output-retention.js";

type Capture = Awaited<ReturnType<typeof createSystemOutputCapture>>;
const CONTEXT_STREAMS = Object.freeze(["stdout", "stderr"] as const);

export function createLocalSystemCommandOutput(plugin: RuntimePluginLoadContext): SystemCommandOutputFactory {
  const root = join(plugin.stateDir, "command-output");
  const retentionMs = systemCommandOutputRetentionMs(plugin);
  const initialization = scheduleLocalSystemOutputCleanup(root, retentionMs);
  return (context) => {
    let captured: Capture | undefined;
    async function capture(run: (sink: SystemProcessCapture) => Promise<SystemProcessResult>) {
      await initialization;
      await ensureWindowsOutputDirectory(root);
      captured = await createSystemOutputCapture(root, retentionMs, redactSecretText);
      let result: SystemProcessResult;
      try { result = await run(captured.capture); }
      catch (error) { await captured.finish(); throw error; }
      const streams = await captured.finish(result);
      return { ...captured.processResult!, stdout: streams.stdout, stderr: streams.stderr,
        outputTruncated: Boolean(captured.failure) };
    }
    const provider = plugin.commandSandbox;
    let failure: string | undefined;
    // Preserve a safe reason before the generic process adapter converts the rejection to output_failed.
    const sandbox: PluginCommandSandbox | undefined = provider && {
      async start(request, paths) {
        const child = await provider.start(request, paths);
        void child.completion.catch(error => { if (error instanceof Error) failure = workFolderFailureMessage(error.message); });
        return child;
      },
    };
    return {
      run: (input) => input.abortSignal?.aborted ? runSystemProcess(input) : capture((sink) => runSystemProcess(input, sink)),
      ...(sandbox ? { runSandbox: (request: SandboxCommandRequest) =>
        capture((sink) => runSandboxSystemCommand(sandbox, request, sink, context?.runtimePathResolver ?? plugin.runtimePathResolver)) } : {}),
      async present(target, result) {
        if (captured?.failure) return outputFailure(target, result, context, captured.receipt, captured.failure, captured.failureKind);
        const receipt = buildSystemProcessResult(target, result, "command_process_completion");
        const error = result.status === "output_failed" && failure ? failure : receipt.error;
        const output = withCommandStreams({
          ...receipt,
          ...(error ? {error} : {}),
          content: localCommandSummary(target, result, error),
          data: { ...receipt.data, ...(captured?.receipt ? { outputCapture: captured.receipt } : {}) },
        }, result.stdout, result.stderr);
        const delivered = deliverPluginTextResult(output, CONTEXT_STREAMS, context?.resultBudget);
        if (delivered.errorCode === "plugin_result_too_large")
          return outputFailure(target, result, context, captured?.receipt);
        return delivered;
      },
    };
  };
}

function outputFailure(target: SystemTarget, result: SystemProcessResult, context?: ToolExecutionContext,
  capture?: SystemOutputReceipt, captureFailure?: string, failureKind?: "security" | "storage"): ToolImplementationOutput {
  const failureCode = failureKind === "security" ? "system_output_protection_failed" : "system_output_storage_failed";
  const writes = projectSandboxWriteReceipt(result);
  const message = "The command was dispatched. Its output could not be delivered completely; do not repeat the command just to retrieve output. Inspect the process receipt and retained capture.";
  return failureResult({
    errorCode: captureFailure ? failureCode : "system_output_delivery_pending",
    message,
    ...(writes.change ? { change: writes.change } : {}),
    ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
    data: { target: target.id, transport: target.transport, processStatus: result.status, ...(result.workspace ? {workspace: result.workspace} : {}),
      ...writes.data,
      spawnedProcess: result.spawnedProcess ?? null, exitCode: result.exitCode,
      outputCapture: capture ?? null,
      ...(captureFailure && failureKind === "security" ? { securityFailure: captureFailure } : {}),
      ...(captureFailure && failureKind !== "security" ? { storageFailure: captureFailure } : {}),
      outputDelivery: "pending", evidenceScope: "command_process_completion", independentOutcomeCheck: "not_performed" },
  }, context?.resultBudget);
}

export function systemCommandOutputRetentionMs(plugin: RuntimePluginLoadContext): number {
  return readBoundedInteger(plugin.config?.outputRetentionMs, {
    name: "outputRetentionMs", defaultValue: DEFAULT_SYSTEM_OUTPUT_RETENTION_MS,
    minimum: 1, maximum: Number.MAX_SAFE_INTEGER,
  });
}
