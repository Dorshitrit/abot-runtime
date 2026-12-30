import { isDeepStrictEqual } from "node:util";
import type { ChatMessage } from "../../model-gateway/types.js";
import { OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH } from "../orchestration/capability-adapters/observation-output.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult, RoleCapabilityExecution } from "../orchestration/role-calls/contracts.js";
import { projectRoleCallWorkResultLineage } from "../orchestration/role-calls/work-result-lineage.js";
import { isRecord } from "../validation/strict-record.js";
import { projectCanonicalRequestToolResult, projectToolResultReceipt } from "./canonical-capability-result.js";
import { matchesExecutionAdapterResultView } from "./execution-result-window.js";
import { bindRequestToolResultsMessage, readBoundRequestToolResultsView } from "./request-tool-results-message-binding.js";
import type { RequestToolResult } from "./request-tool-results.js";
import type { HandoffRow } from "./super-result-handoff-copies.js";
import { carrySupervisorReceiptCoverage } from "./super-write-summary-references.js";

type DirectWorker = Readonly<{ row: HandoffRow; result: RoleCallResult }>;

/** A steering yield has no Worker report. Complete only the caller's still-visible
 * reference receipts, after checkpoint selection and before provider counting.
 * Never change the stored result, accept the interrupted decision or grant work. */
export function projectYieldedWorkerOutput(
  head: RoleCallLedgerHead, caller: RoleCallFrame, workers: readonly DirectWorker[], messages: readonly ChatMessage[],
): readonly ChatMessage[] {
  if (!workers.some(({ result }) => result.outcome === "yielded")) return messages;
  const executions = yieldedExecutions(head, caller, workers);
  if (!executions.size) return messages;
  const message = messages.find(candidate => readBoundRequestToolResultsView(candidate));
  if (!message) return messages;
  const view = readBoundRequestToolResultsView(message);
  if (!view || view.sourceRevision !== head.revision || view.scope) return messages;
  const packet: { results: RequestToolResult[] } = JSON.parse(message.content);
  const results = [...packet.results];
  let remaining = head.policy.limits.maxResultChars;
  // Prefer the most recent observations without changing the ledger order.
  for (let index = results.length - 1; index >= 0; index--) {
    const row = results[index]!;
    const execution = executions.get(row.executionId);
    if (!execution || !isVisibleReceipt(head, execution, row)) continue;
    const output = streamOutput(execution, row.summary, remaining);
    if (!output) continue;
    results[index] = { ...row, ...output.fields };
    remaining -= output.characters;
  }
  if (results.every((row, index) => row === packet.results[index])) return messages;
  const updated = bindRequestToolResultsMessage(view, JSON.stringify({ ...packet, results }));
  const projected = carrySupervisorReceiptCoverage(message, updated);
  return messages.map(candidate => candidate === message ? projected : candidate);
}

function yieldedExecutions(head: RoleCallLedgerHead, caller: RoleCallFrame, workers: readonly DirectWorker[]) {
  const owned = new Map<string, string>();
  for (const { result, row } of workers) {
    const receipt = result.receipt;
    if (result.outcome !== "yielded" || receipt?.kind !== "work_result_v1" || receipt.callerCallId !== caller.callId) continue;
    if (row.steeringVersion !== result.steeringVersion || !isDeepStrictEqual(row.workReceipt, receipt)) continue;
    const lineage = projectRoleCallWorkResultLineage({ state: head.state, receipt });
    if (!lineage || !isDeepStrictEqual(row.workLineage, lineage)) continue;
    for (const id of lineage.capabilityExecutionIds) owned.set(id, result.producerCallId);
  }
  const executions = new Map(head.state.capabilityExecutions
    .filter(execution => owned.get(execution.executionId) === execution.callId && execution.status === "settled" &&
      execution.receiptSource !== "assessment")
    .map(execution => [execution.executionId, execution]));
  // A later Worker can already carry these observations in a full, bound report.
  for (const { result } of workers) {
    if (!executions.size) break;
    if (!result.workerReportBinding) continue;
    const { evidence } = JSON.parse(result.summary);
    for (const dependency of evidence.dependencyResults) {
      if (!Array.isArray(dependency.observations)) continue;
      for (const observation of dependency.observations) {
        if (!isRecord(observation) || typeof observation.executionId !== "string") continue;
        const execution = executions.get(observation.executionId);
        if (execution?.exactResult && execution.callId === observation.callId &&
            matchesExecutionAdapterResultView(observation.adapterResult, execution.exactResult))
          executions.delete(observation.executionId);
      }
    }
  }
  return executions;
}

function isVisibleReceipt(
  head: RoleCallLedgerHead, execution: RoleCapabilityExecution, row: RequestToolResult,
): row is Extract<RequestToolResult, { summary: string }> {
  if (row.summaryProjection || row.summary === undefined || row.callId !== execution.callId) return false;
  return isDeepStrictEqual(row, projectToolResultReceipt(projectCanonicalRequestToolResult(head, execution), execution));
}

/** Only independent standard streams supplement a restricted receipt. Its
 * primary text, change body, controls and arbitrary adapter data stay private. */
function streamOutput(execution: RoleCapabilityExecution, summary: string, remaining: number) {
  const adapter = execution.exactResult;
  if (adapter?.kind !== "registered_tool_execution_result_v1") return;
  const fields: Record<string, string | number> = {};
  let characters = 0;
  for (const channel of ["stdout", "stderr"] as const) {
    const text = adapter.result[channel];
    if (!text || text.trim() === summary) continue;
    const space = remaining - characters;
    const part = text.length <= space ? text : text.slice(0, Math.min(space, OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH))
      .replace(/[\uD800-\uDBFF]$/u, "");
    if (part) fields[channel] = part;
    if (part.length < text.length) fields[channel + "OmittedCharacters"] = text.length - part.length;
    characters += part.length;
  }
  if (!Object.keys(fields).length) return;
  return { fields, characters };
}
