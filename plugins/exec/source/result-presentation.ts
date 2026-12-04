import {
  deliverPluginTextResult,
  projectSandboxWriteReceipt,
  type ToolImplementationOutput,
  type ToolResultBudget,
} from "../../../src/plugin-sdk/index.js";
import {
  captureExecFilesystemSnapshot,
  diffExecFilesystemSnapshots,
} from "./filesystem-observer.js";
import { summarizeExecFilesystemObservation } from "./filesystem-summary.js";
import { terminalExecError } from "./errors.js";
import type {
  ExecActionSummary,
  ExecFilesystemDelta,
  ExecProcessSnapshot,
  ExecStreamSnapshot,
  ExecStreamMetadata,
  PendingExecExecution,
} from "./types.js";

const EXEC_CONTEXT_TEXT_FIELDS = Object.freeze(["stdout", "stderr"] as const);

function streamReceipt(
  snapshot: ExecStreamSnapshot,
  field: "stdout" | "stderr",
): string {
  if (snapshot.text) return `See the ${field} field (${snapshot.text.length} characters).`;
  return snapshot.sawOutput
    ? "(no new output; earlier output was already returned)"
    : "(empty)";
}

function renderedOutput(lines: readonly string[]): Readonly<{
  output: string;
  metadata: ExecStreamMetadata;
}> {
  const output = lines.join("\n");
  return Object.freeze({
    output,
    metadata: Object.freeze({
      truncated: false,
      originalChars: output.length,
      returnedChars: output.length,
      omittedChars: 0,
    }),
  });
}

function outputBoundsData(
  snapshot: ExecProcessSnapshot,
  rendered: ExecStreamMetadata,
) {
  return Object.freeze({
    maxChars: null,
    stdout: snapshot.stdout.metadata,
    stderr: snapshot.stderr.metadata,
    rendered,
  });
}

export function runningResult(
  snapshot: ExecProcessSnapshot,
  execution: PendingExecExecution,
  resultBudget?: ToolResultBudget,
): ToolImplementationOutput {
  const nextCursor = snapshot.nextCursor ?? 1;
  const rendered = renderedOutput(
    [
      `Command: ${execution.commandPreview}`,
      `CWD: ${execution.cwd.logicalPath}`,
      "Process status: running",
      `Process ID: ${snapshot.processId}`,
      `Next cursor: ${nextCursor}`,
      "STDOUT since the previous observation:",
      streamReceipt(snapshot.stdout, "stdout"),
      "STDERR since the previous observation:",
      streamReceipt(snapshot.stderr, "stderr"),
      "Continue this exact process with exec_wait; do not run the command again.",
    ],
  );
  return deliverPluginTextResult({
    ok: false,
    producedNewInformation: false,
    errorCode: "exec_process_running",
    error:
      "The command is still running. Continue it with exec_wait using the returned process ID and cursor.",
    output: rendered.output,
    stdout: snapshot.stdout.text,
    stderr: snapshot.stderr.text,
    data: {
      processId: snapshot.processId,
      processStatus: "running",
      nextCursor,
      outputBounds: outputBoundsData(snapshot, rendered.metadata),
      observationMeta: {
        kind: "volatile_external",
        carryPolicy: "never",
      },
    },
  }, EXEC_CONTEXT_TEXT_FIELDS, resultBudget);
}

async function captureFilesystemDelta(
  execution: PendingExecExecution,
): Promise<ExecFilesystemDelta | null> {
  if (!execution.filesystemStateBefore) return null;
  try {
    const after = await captureExecFilesystemSnapshot(
      execution.cwd.absolutePath,
      execution.cwd.logicalPath,
    );
    return diffExecFilesystemSnapshots(execution.filesystemStateBefore, after);
  } catch {
    return null;
  }
}

type ExecFilesystemEvidenceProjection = Readonly<{
  outputLines: readonly string[];
  mutationGrounding: string;
}>;

function projectExecFilesystemEvidence(
  delta: ExecFilesystemDelta,
  logicalRoot: string,
): ExecFilesystemEvidenceProjection {
  const effects = delta.actions.map(renderExecFilesystemEffect);
  const omittedEffectCount = Math.max(
    0,
    delta.changedEntryCount - effects.length,
  );
  const omittedEffectLine =
    omittedEffectCount > 0
      ? `- ${omittedEffectCount} additional changed ${omittedEffectCount === 1 ? "entry" : "entries"} omitted by the ${delta.observation.actionLimit}-effect projection limit.`
      : undefined;
  const outputLines = Object.freeze([
    "Filesystem effects observed:",
    ...effects,
    ...(omittedEffectLine ? [omittedEffectLine] : []),
  ]);
  return Object.freeze({
    outputLines,
    mutationGrounding: [
      "Observed post-command filesystem effects (settled tool evidence; not command intent, semantic verification, or complete artifact content):",
      `- observation root: ${logicalRoot}`,
      `- observation complete: ${delta.observation.complete}`,
      `- changed entries: ${delta.changedEntryCount}`,
      `- listed effects: ${effects.length}`,
      `- effects truncated: ${delta.observation.actionsTruncated}`,
      "Effects:",
      ...effects,
      ...(omittedEffectLine ? [omittedEffectLine] : []),
    ].join("\n"),
  });
}

function renderExecFilesystemEffect(action: ExecActionSummary): string {
  const target = action.target ? `: ${action.target}` : "";
  const state =
    action.details === "exec_filesystem_created"
      ? "created"
      : action.details === "exec_filesystem_modified"
        ? "modified"
        : action.details === "exec_filesystem_removed"
          ? "removed"
          : undefined;
  return `- ${action.type}${target}${state ? ` (${state})` : ""}`;
}

export async function finalizeExecResult(params: {
  snapshot: ExecProcessSnapshot;
  execution: PendingExecExecution;
  cancellationIsSuccess?: boolean;
  resultBudget?: ToolResultBudget;
}): Promise<ToolImplementationOutput> {
  const { snapshot, execution } = params;
  const exitCode = snapshot.exitCode ?? -1;
  const cancellationIsSuccess =
    params.cancellationIsSuccess === true &&
    snapshot.terminationReason === "cancelled";
  const filesystemDelta = execution.sandboxed ? null : await captureFilesystemDelta(execution);
  const writes = execution.sandboxed ? projectSandboxWriteReceipt(snapshot) : undefined;
  const filesystemSummary = execution.sandboxed
    ? writes?.summary || "Execution environment: sandbox."
    : summarizeExecFilesystemObservation(filesystemDelta, execution.cwd.logicalPath);
  const observedStateChange = filesystemDelta?.observedStateChange === true || writes?.data.mutationEvidence === true;
  const filesystemEvidence =
    observedStateChange && filesystemDelta
      ? projectExecFilesystemEvidence(
          filesystemDelta,
          execution.cwd.logicalPath,
        )
      : null;
  const commandHasData = snapshot.stdout.sawOutput || snapshot.stderr.sawOutput;
  const ok = exitCode === 0 || cancellationIsSuccess;
  const inconclusiveSuccess =
    exitCode === 0 && !commandHasData && !observedStateChange && !writes?.data.changeSetId;
  const producedNewInformation =
    observedStateChange || Boolean(writes?.data.changeSetId) || cancellationIsSuccess || (ok && commandHasData);
  const actions = filesystemDelta?.actions ?? [];
  const resultSummary = cancellationIsSuccess
    ? "Result summary: the running command was cancelled."
    : inconclusiveSuccess
      ? execution.sandboxed
        ? "Result summary: the sandbox command completed without output or a file receipt."
        : "Result summary: the command completed without observable output or filesystem change. Inspect a concrete target or use a dedicated creation capability."
      : "";
  const rendered = renderedOutput(
    [
      `Command: ${execution.commandPreview}`,
      `CWD: ${execution.cwd.logicalPath}`,
      `Process ID: ${snapshot.processId}`,
      `Process status: ${snapshot.terminationReason ?? "completed"}`,
      `Exit code: ${exitCode}`,
      filesystemSummary,
      ...(execution.sandboxed && snapshot.workspace ? [
        `The isolated copy contained ${snapshot.workspace.includedFiles} files. Excluded entries: ${snapshot.workspace.excludedInputs} at input and ${snapshot.workspace.excludedOutputs} at export.`,
      ] : []),
      ...(filesystemEvidence ? filesystemEvidence.outputLines : []),
      "STDOUT:",
      streamReceipt(snapshot.stdout, "stdout"),
      "STDERR:",
      streamReceipt(snapshot.stderr, "stderr"),
      ...(resultSummary ? [resultSummary] : []),
    ],
  );
  const processStatus = snapshot.terminationReason ?? "completed";
  const data = {
    ...(commandHasData ? { hasData: true } : {}),
    ...(observedStateChange ? { mutationEvidence: true } : {}),
    ...(filesystemEvidence
      ? { mutationGrounding: filesystemEvidence.mutationGrounding }
      : {}),
    processId: snapshot.processId,
    processStatus,
    outputBounds: outputBoundsData(snapshot, rendered.metadata),
    ...(execution.sandboxed
      ? { sandboxed: true, ...(snapshot.workspace ? {workspace: snapshot.workspace} : {}), ...writes?.data }
      : { filesystemObservation: filesystemDelta?.observation ?? { available: false } }),
    observationMeta: {
      kind: "volatile_external" as const,
      carryPolicy: "never" as const,
    },
  };
  const common = {
    output: rendered.output,
    progress: observedStateChange || cancellationIsSuccess,
    producedNewInformation,
    actions: [...actions],
    exitCode,
    stdout: snapshot.stdout.text,
    stderr: snapshot.stderr.text,
    data,
  };
  if (ok && (!inconclusiveSuccess || cancellationIsSuccess)) {
    return deliverPluginTextResult({ ok: true, ...common }, EXEC_CONTEXT_TEXT_FIELDS, params.resultBudget);
  }
  const failure = inconclusiveSuccess
    ? { errorCode: "no_observable_result", message: resultSummary }
    : terminalExecError(snapshot.terminationReason, exitCode, execution);
  const failureSummary = `${failure.message} ${filesystemSummary}`;
  return deliverPluginTextResult({
    ok: false,
    ...common,
    error: execution.sandboxed ? failureSummary : `${failureSummary} Process exit status does not establish that earlier effects were undone.`,
    errorCode: failure.errorCode,
  }, EXEC_CONTEXT_TEXT_FIELDS, params.resultBudget);
}
