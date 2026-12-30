import {
  deliverPluginTextResult,
  projectSandboxWriteReceipt,
  type ResultContent,
  type ToolImplementationOutput,
  type ToolProcessOutputData,
  type ToolProcessStreamBounds,
  type ToolResultBudget,
} from "../../../src/plugin-sdk/index.js";
import {
  captureExecFilesystemSnapshot,
  diffExecFilesystemSnapshots,
} from "./filesystem-observer.js";
import { summarizeExecFilesystemObservation } from "./filesystem-summary.js";
import { terminalExecError } from "./errors.js";
import { sandboxResultDiagnostics } from "./sandbox-diagnostics.js";
import type {
  ExecActionSummary,
  ExecFilesystemDelta,
  ExecProcessSnapshot,
  ExecStreamSnapshot,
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
  content: string;
  metadata: ToolProcessStreamBounds;
}> {
  const content = lines.join("\n");
  return Object.freeze({
    content,
    metadata: Object.freeze({
      truncated: false,
      originalChars: content.length,
      returnedChars: content.length,
      omittedChars: 0,
    }),
  });
}

function outputBoundsData(
  snapshot: ExecProcessSnapshot,
  rendered: ToolProcessStreamBounds,
) {
  return Object.freeze({
    maxChars: null,
    stdout: snapshot.stdout.metadata,
    stderr: snapshot.stderr.metadata,
    rendered,
  });
}

export function runningResult(
  operation: "exec" | "exec_wait",
  snapshot: ExecProcessSnapshot,
  execution: PendingExecExecution,
  resultBudget?: ToolResultBudget,
): ToolImplementationOutput {
  const nextCursor = snapshot.nextCursor ?? 1;
  const phase = snapshot.queued ? "queued" : "running";
  const waitSearchHint =
    "If wait_for_process is not currently selectable, search for it by its exact name.";
  const rendered = renderedOutput(
    [
      `Command: ${execution.commandPreview}`,
      `CWD: ${execution.cwd.logicalPath}`,
      `Process status: ${phase}`,
      `Process ID: ${snapshot.processId}`,
      `Next cursor: ${nextCursor}`,
      "STDOUT since the previous observation:",
      streamReceipt(snapshot.stdout, "stdout"),
      "STDERR since the previous observation:",
      streamReceipt(snapshot.stderr, "stderr"),
      "Continue this exact process with the wait_for_process operation, using the process ID and cursor above.",
      waitSearchHint,
      "execute_command cannot continue a running process; it would only start a new command.",
    ],
  );
  return deliverPluginTextResult({
    ok: false,
    errorCode: "exec_process_running",
    error: `The command is still ${phase}. Continue it with wait_for_process (process_id=${snapshot.processId}, cursor=${nextCursor}). Do not restart it. ${waitSearchHint}`,
    content: rendered.content,
    stdout: snapshot.stdout.text,
    stderr: snapshot.stderr.text,
    data: {
      // Reusing the launch starts another command. A wait just advances the cursor.
      ...(operation === "exec" ? { controlRepair: "unavailable" } : {}),
      processId: snapshot.processId,
      processStatus: phase,
      nextCursor,
      outputBounds: outputBoundsData(snapshot, rendered.metadata),
    } satisfies ToolProcessOutputData,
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

function projectExecFilesystemEvidence(
  delta: ExecFilesystemDelta,
  logicalRoot: string,
): ResultContent {
  const effects = delta.actions.map(renderExecFilesystemEffect);
  const omittedEffectCount = Math.max(
    0,
    delta.changedEntryCount - effects.length,
  );
  const omittedEffectLine =
    omittedEffectCount > 0
      ? `- ${omittedEffectCount} additional changed ${omittedEffectCount === 1 ? "entry" : "entries"} omitted by the ${delta.observation.actionLimit}-effect projection limit.`
      : undefined;
  return Object.freeze({
    content: [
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

export function execSandboxWriteReceipt(snapshot: ExecProcessSnapshot) {
  const writes = projectSandboxWriteReceipt(snapshot);
  const directoriesChanged = snapshot.workspace?.directoriesChanged === true && !snapshot.workspace.temporary;
  const change = directoriesChanged
    ? { content: [writes.change?.content, "The host applied directory changes to the source folder."].filter(Boolean).join(" ") }
    : writes.change;
  return { data: writes.data, change, directoriesChanged };
}

// A repair reuses the original command. Only an ordinary failed exit with
// a complete observation and no changes is a candidate for that shortcut.
function canRepairFailedCommand(
  snapshot: ExecProcessSnapshot,
  execution: PendingExecExecution,
  filesystemDelta: ExecFilesystemDelta | null,
): boolean {
  if (snapshot.terminationReason !== "completed" || (snapshot.exitCode ?? -1) <= 0) return false;
  if (!execution.sandboxed) {
    return filesystemDelta?.observation.complete === true && !filesystemDelta.observedStateChange;
  }
  const workspace = snapshot.workspace;
  return !!workspace && !workspace.temporary && !workspace.directoriesChanged &&
    !workspace.fileReceiptId && !workspace.remainingChanges && workspace.excludedOutputs === 0 &&
    !snapshot.appliedFiles && !snapshot.changeSetId && !snapshot.sandboxWritebackWithheld;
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
  const writes = execution.sandboxed ? execSandboxWriteReceipt(snapshot) : undefined;
  const diagnostics = execution.sandboxed ? sandboxResultDiagnostics(snapshot) : undefined;
  const filesystemSummary = execution.sandboxed
    ? "Execution environment: sandbox."
    : summarizeExecFilesystemObservation(filesystemDelta, execution.cwd.logicalPath);
  const observedStateChange = filesystemDelta?.observedStateChange === true ||
    (writes?.data.appliedFiles ?? 0) > 0 || writes?.directoriesChanged === true;
  const change =
    observedStateChange && filesystemDelta
      ? projectExecFilesystemEvidence(
          filesystemDelta,
          execution.cwd.logicalPath,
        )
      : writes?.change;
  const commandHasData = snapshot.stdout.sawOutput || snapshot.stderr.sawOutput;
  const ok = exitCode === 0 || cancellationIsSuccess;
  const inconclusiveSuccess =
    exitCode === 0 && !commandHasData && !observedStateChange && !writes?.data.changeSetId;
  const succeeded = ok && (!inconclusiveSuccess || cancellationIsSuccess);
  const actions = filesystemDelta?.actions ?? [];
  const processStatus = snapshot.terminationReason ?? "completed";
  // Keep the actual exit code for callers checking process status. A silent
  // exit alone supplies no evidence that an intended change took effect.
  const effectSummary = "Effect unverified. No output or filesystem change was confirmed. Check the target before reporting or repeating a change.";
  const rendered = renderedOutput(
    [
      ...(inconclusiveSuccess ? [effectSummary] : []),
      `Command: ${execution.commandPreview}`,
      `CWD: ${execution.cwd.logicalPath}`,
      `Process ID: ${snapshot.processId}`,
      ...(inconclusiveSuccess ? [] : [`Process status: ${processStatus}`, `Exit code: ${exitCode}`]),
      filesystemSummary,
      ...(execution.sandboxed && snapshot.workspace ? [
        `The isolated copy contained ${snapshot.workspace.includedFiles} files. Excluded entries: ${snapshot.workspace.excludedInputs} at input and ${snapshot.workspace.excludedOutputs} at export.`,
      ] : []),
      ...(diagnostics?.lines ?? []),
      "STDOUT:",
      streamReceipt(snapshot.stdout, "stdout"),
      "STDERR:",
      streamReceipt(snapshot.stderr, "stderr"),
      ...(cancellationIsSuccess ? ["Result summary: the running command was cancelled."] : []),
    ],
  );
  const withholdRepair = succeeded
    ? observedStateChange || !!writes?.data.changeSetId
    : !canRepairFailedCommand(snapshot, execution, filesystemDelta);
  const data = {
    ...(withholdRepair ? { controlRepair: "unavailable" } : {}),
    ...(commandHasData ? { hasData: true } : {}),
    processId: snapshot.processId,
    processStatus,
    outputBounds: outputBoundsData(snapshot, rendered.metadata),
    ...(execution.sandboxed
      ? { sandboxed: true, ...(snapshot.workspace ? {workspace: snapshot.workspace} : {}), ...writes?.data }
      : { filesystemObservation: filesystemDelta?.observation ?? { available: false } }),
  } satisfies ToolProcessOutputData;
  const common = {
    content: rendered.content,
    ...(change ? { change } : {}),
    actions: [...actions],
    exitCode,
    stdout: snapshot.stdout.text,
    stderr: snapshot.stderr.text,
    data,
  };
  if (succeeded) {
    return deliverPluginTextResult({ ok: true, ...common }, EXEC_CONTEXT_TEXT_FIELDS, params.resultBudget);
  }
  const failure = inconclusiveSuccess
    ? { errorCode: "no_observable_result", message: effectSummary }
    : terminalExecError(snapshot.terminationReason, exitCode, execution);
  const failureSummary = [diagnostics?.message ?? failure.message, filesystemSummary, diagnostics?.failureDetail]
    .filter(Boolean).join(" ");
  return deliverPluginTextResult({
    ok: false,
    ...common,
    error: execution.sandboxed ? failureSummary : `${failureSummary} Process exit status does not establish that earlier effects were undone.`,
    errorCode: failure.errorCode,
  }, EXEC_CONTEXT_TEXT_FIELDS, params.resultBudget);
}
