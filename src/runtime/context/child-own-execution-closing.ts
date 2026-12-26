import type { ChatMessage } from "../../model-gateway/types.js";

type RecordValue = Record<string, unknown>;

/**
 * Closes a returned Worker's result message with the runtime-observed footprint of that call.
 * The stored report already carries it; the closing position keeps the fact after the authored
 * assessment and the receipt. A report without the fact projects nothing, so earlier results
 * keep their stored message bytes.
 */
export function projectChildOwnExecutionClosing(
  child: Readonly<{ roleId: string; summary: string }>,
): Readonly<RecordValue> {
  if (child.roleId !== "worker") return Object.freeze({});
  const report = readRecord(child.summary);
  if (report?.kind !== "runtime_worker_execution_report_v1") return Object.freeze({});
  const ownExecution = projectWorkerOwnExecution(report.ownExecution);
  return Object.freeze(ownExecution ? { childOwnExecution: ownExecution } : {});
}

/** Project only current counts. The original report stays intact for binding checks. */
export function projectWorkerOwnExecution(value: unknown) {
  if (!isRecord(value) || value.authority !== "runtime_observed") return undefined;
  const { authority, settledExecutionCount, succeededExecutionCount, presenceEffect } = value;
  if (!Number.isSafeInteger(settledExecutionCount) || !Number.isSafeInteger(succeededExecutionCount)) {
    return undefined;
  }
  return Object.freeze({
    authority,
    settledExecutionCount,
    succeededExecutionCount,
    ...(typeof presenceEffect === "string" ? { presenceEffect } : {}),
  });
}

/** Only for canonical source creation and authentication. Derive the historical
 * closing from the stored Worker report, never from the source being checked. */
export function childResultSourceMessage(message: ChatMessage): ChatMessage {
  if (message.role !== "user" || !message.content.includes("succeededMutationCount")) return message;
  const row = readRecord(message.content);
  if (row?.kind !== "runtime_child_result" || row.roleId !== "worker" || typeof row.summary !== "string") return message;
  const report = readRecord(row.summary);
  if (report?.kind !== "runtime_worker_execution_report_v1" || !legacyFootprint(report.ownExecution)) return message;
  const current = projectWorkerOwnExecution(report.ownExecution);
  if (JSON.stringify(row.childOwnExecution) !== JSON.stringify(current)) return message;
  return { ...message, content: JSON.stringify({ ...row, childOwnExecution: report.ownExecution }) };
}

/** Filter the exact report and closing only at the model boundary, after binding. */
export function visibleChildResultMessage(message: ChatMessage): ChatMessage {
  if (message.role !== "user" || !message.content.includes("succeededMutationCount")) return message;
  const row = readRecord(message.content);
  if (row?.kind !== "runtime_child_result" || row.roleId !== "worker") return message;
  const report = typeof row.summary === "string" && !row.summaryProjection ? readRecord(row.summary) : undefined;
  let changed = false;
  if (report?.kind === "runtime_worker_execution_report_v1" && legacyFootprint(report.ownExecution)) {
    row.summary = JSON.stringify({ ...report, ownExecution: projectWorkerOwnExecution(report.ownExecution) });
    changed = true;
  }
  if (legacyFootprint(row.childOwnExecution)) {
    row.childOwnExecution = projectWorkerOwnExecution(row.childOwnExecution);
    changed = true;
  }
  return changed ? { ...message, content: JSON.stringify(row) } : message;
}

function legacyFootprint(value: unknown): value is RecordValue {
  return isRecord(value) && Object.hasOwn(value, "succeededMutationCount") &&
    Number.isSafeInteger(value.succeededMutationCount) && !!projectWorkerOwnExecution(value);
}

function readRecord(text: string): RecordValue | undefined {
  if (!text.startsWith("{")) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
