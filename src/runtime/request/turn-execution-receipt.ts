import { hasExecutionHistoryAuthority } from "../context/execution-history-policy.js";
import type { RoleCallLedgerHead, RoleCapabilityExecution } from "../orchestration/role-calls/index.js";
import {
  createTurnExecutionReceipt,
  type SettledCapabilityOutcome,
  type TurnExecutionReceipt,
} from "../../sessions/memory/turn-execution-receipt.js";
import type { RequestExecutionScope } from "./execution-scope.js";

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
