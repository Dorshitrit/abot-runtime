import { isDeepStrictEqual } from "node:util";
import type { RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { projectRoleCallWorkResultLineage } from "../orchestration/role-calls/work-result-lineage.js";
import { workerReportOwnsExecution } from "../orchestration/role-calls/worker-report-binding.js";
import { isRecord } from "../validation/strict-record.js";

type Row = Record<string, unknown>;

/** States the call footprint as a runtime fact, so an empty outcome list is not left to inference. */
export function summarizeOwnExecution(outcomes: readonly Row[]) {
  const succeeded = outcomes.filter(({ outcome }) => outcome === "succeeded");
  return {
    authority: "runtime_observed",
    settledExecutionCount: outcomes.length,
    succeededExecutionCount: succeeded.length,
    presenceEffect: "Counts only capability executions this call itself ran. settledExecutionCount 0 means this call ran no capability and changed no file, system or external state itself; dependency results are the work of other calls. A returned or completed call with settledExecutionCount 0 performed no action, whatever its assessment says.",
  };
}

/** Only the direct caller sees the closing after the assessment. Keep both sets
 * of counts and the entire canonical report for compaction and approval restore. */
export function projectChildExecutionExplanation(
  head: RoleCallLedgerHead, child: Row, result: RoleCallResult, report: Row,
): Row {
  if (child.summary !== result.summary || child.summaryReference !== undefined) return report;
  if (report.kind !== "runtime_worker_execution_report_v1" || report.authority !== "reference_data") return report;
  const outcomes = report.executionOutcomes;
  if (!Array.isArray(outcomes) || outcomes.length !== 1 || !isRecord(outcomes[0])) return report;
  const outcome = outcomes[0];
  if (outcome.outcome !== "succeeded" || outcome.callId !== result.producerCallId) return report;
  const own = report.ownExecution;
  if (!isRecord(own) || !isDeepStrictEqual(own, summarizeOwnExecution([outcome]))) return report;
  if (!hasMatchingClosing(child, own)) return report;
  if (!hasSingleVerifiedExecution(head, child, result, report, outcome)) return report;
  const { presenceEffect: _explainedByClosing, ...counts } = own;
  return { ...report, ownExecution: counts };
}

function hasMatchingClosing(child: Row, own: Row): boolean {
  if (!isDeepStrictEqual(child.childOwnExecution, own)) return false;
  const fields = Object.keys(child);
  const closing = fields.indexOf("childOwnExecution");
  return closing > fields.indexOf("summary") && closing > fields.indexOf("workReceipt");
}

function hasSingleVerifiedExecution(
  head: RoleCallLedgerHead, child: Row, result: RoleCallResult, report: Row, outcome: Row,
): boolean {
  const receipt = result.receipt;
  if (result.outcome !== "completed" || receipt?.kind !== "work_result_v1") return false;
  if (receipt.callerCallId !== child.callerCallId || receipt.sourceRevision !== report.sourceRevision) return false;
  if (child.steeringVersion !== result.steeringVersion || !isDeepStrictEqual(child.workReceipt, receipt)) return false;
  const lineage = projectRoleCallWorkResultLineage({ state: head.state, receipt });
  if (!lineage || lineage.capabilityExecutionIds.length !== 1 || !isDeepStrictEqual(child.workLineage, lineage)) return false;
  const [id] = lineage.capabilityExecutionIds;
  if (id !== outcome.executionId || !workerReportOwnsExecution(result, id)) return false;
  const execution = head.state.capabilityExecutions.find(entry => entry.executionId === id);
  return execution?.status === "settled" && execution.callId === result.producerCallId && execution.outcome === "succeeded" &&
    execution.invocationAttempt === outcome.invocationAttempt && execution.capabilityId === outcome.capabilityId;
}
