import { serializeToolObservation, SUPERVISOR_TOOL_OBSERVATION_KIND } from "../../sessions/memory/execution-observation.js";
import { projectCanonicalRequestToolResult, projectToolResultReceipt } from "../context/canonical-capability-result.js";
import { canRetainToolResult, hasExecutionHistoryAuthority } from "../context/execution-history-policy.js";
import { hasSuperContextContract } from "../context/super-context-policy.js";
import { projectExecutionHistoryObservation } from "../steps/execution-agent/history-observation.js";
import type { RequestObservation, RequestRunnerResult } from "./result.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCapabilityExecution } from "../orchestration/role-calls/index.js";
import {
  createTurnExecutionReceipt,
  type SettledCapabilityOutcome,
  type TurnExecutionReceipt,
} from "../../sessions/memory/turn-execution-receipt.js";
import type { RequestExecutionScope } from "./execution-scope.js";

export function projectRootTurnHistory(
  request: RequestExecutionScope,
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  handoff?: RequestObservation,
): Pick<RequestRunnerResult, "finalObservation" | "executionReceipt"> {
  const finalObservation = projectRootHistoryObservation(request, head, call, handoff);
  const executionReceipt = projectTurnExecutionReceipt(request, head);
  return {
    ...(finalObservation ? { finalObservation } : {}),
    ...(executionReceipt ? { executionReceipt } : {}),
  };
}

function projectRootHistoryObservation(
  request: RequestExecutionScope,
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  handoff?: RequestObservation,
): RequestObservation | undefined {
  if (hasExecutionHistoryAuthority(request.executionPolicy.authority))
    return projectExecutionHistoryObservation(request, head, call) ?? handoff;
  if (handoff || !hasSuperContextContract(request.executionPolicy.authority, "supervisor")) return handoff;
  if (head.state.requestId !== request.requestId || head.state.rootCallId !== call.callId ||
      !hasSuperContextContract(head.policy.authority, "supervisor")) return undefined;
  const results = head.state.capabilityExecutions
    .filter(execution => execution.callId !== call.callId && canRetainToolResult(execution))
    .map(execution => projectToolResultReceipt(projectCanonicalRequestToolResult(head, execution), execution));
  if (!results.length) return undefined;
  return { observationContent: serializeToolObservation(SUPERVISOR_TOOL_OBSERVATION_KIND, request.requestId, results) };
}

/**
 * Record that capabilities settled during this request, for later root history.
 * Execution Agent history already carries its own settled tool evidence.
 */
export function projectTurnExecutionReceipt(
  request: Pick<RequestExecutionScope, "requestId" | "executionPolicy">,
  head: RoleCallLedgerHead,
): TurnExecutionReceipt | undefined {
  if (hasExecutionHistoryAuthority(request.executionPolicy.authority)) return undefined;
  if (head.state.requestId !== request.requestId) return undefined;
  return createTurnExecutionReceipt(
    request.requestId,
    head.state.capabilityExecutions.flatMap(projectSettledCapabilityOutcome),
  );
}

function projectSettledCapabilityOutcome(
  execution: RoleCapabilityExecution,
): readonly SettledCapabilityOutcome[] {
  if (execution.status !== "settled") return [];
  if (execution.outcome === null) return [];
  return [{ capabilityId: execution.capabilityId, outcome: execution.outcome }];
}
