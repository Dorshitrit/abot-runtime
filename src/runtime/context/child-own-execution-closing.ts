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
  const ownExecution = report?.ownExecution;
  if (
    report?.kind !== "runtime_worker_execution_report_v1" ||
    !isRecord(ownExecution) ||
    ownExecution.authority !== "runtime_observed"
  ) {
    return Object.freeze({});
  }
  return Object.freeze({ childOwnExecution: ownExecution });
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
