import { independentAssessment } from "../../capability-adapters/result-content.js";
import {
  ROLE_CAPABILITY_CONTENT_MAX_LENGTH,
  type RoleCallFrame,
  type RoleCallPolicy,
  type RoleCallState,
  type RoleCapabilitySettlement,
  type RoleCapabilityExecution,
} from "../contracts.js";
import {
  replayRoleOperationSupervisionEvidence,
  projectOperationSupervisionSettlements,
} from "../operation-supervision.js";
import { replaceCall } from "./call-frame-state.js";
import {
  isExactResultValidForCall,
  isOptionalBoundedText,
  isValidCapabilityResultReferences,
} from "../reducer-primitives.js";

type CapabilitySettlement = Omit<RoleCapabilitySettlement, "executionId">;

// Bind the upgrade to the exact frozen admission. An ID, copied snapshot or
// settlement command cannot remove a native operation's constraint.
const restoredWithoutDeclaration = new WeakSet<RoleCapabilityExecution>();

export function markRestoredWithoutDeclaration(execution: RoleCapabilityExecution): void {
  restoredWithoutDeclaration.add(execution);
}

export function executionForSettlement(execution: RoleCapabilityExecution): RoleCapabilityExecution {
  if (!restoredWithoutDeclaration.has(execution)) return execution;
  const { declaredEffect: _legacy, ...current } = execution;
  return current;
}

export function hasValidCapabilitySettlement(
  settlement: CapabilitySettlement,
  call: RoleCallFrame,
  policy: RoleCallPolicy,
): boolean {
  if (!isOptionalBoundedText(settlement.summary, policy.limits.maxResultChars)) return false;
  if (!isOptionalBoundedText(settlement.content, ROLE_CAPABILITY_CONTENT_MAX_LENGTH)) return false;
  if (!isValidCapabilityResultReferences(settlement.references)) return false;
  if (!isExactResultValidForCall(call, settlement.exactResult)) return false;
  return settlement.outcome === "succeeded" || settlement.outcome === "failed";
}

export function settleCapabilityExecutionRecord(
  execution: RoleCapabilityExecution,
  settlement: CapabilitySettlement,
): RoleCapabilityExecution {
  const { exactResult } = settlement;
  const assessment = independentAssessment(exactResult, settlement);
  return {
    ...execution,
    status: "settled",
    outcome: settlement.outcome,
    outcomeFingerprint: settlement.outcomeFingerprint ?? null,
    ...(assessment ? { assessment } : {}),
    ...(assessment && settlement.summary?.trim() === (assessment.summary ?? assessment.content)
      ? { receiptSource: "assessment" as const } : {}),
    ...(settlement.references && settlement.references.length > 0
      ? { references: Object.freeze([...settlement.references]) }
      : {}),
    exactResult,
  };
}

/** Commit each receipt immediately. Only the last receipt releases the caller. */
export function applyCapabilitySettlement(
  state: RoleCallState,
  call: RoleCallFrame,
  settlement: RoleCapabilitySettlement,
  admitted: RoleCapabilityExecution,
): RoleCallState {
  const capabilityExecutions = state.capabilityExecutions.map((execution) =>
    execution.executionId === settlement.executionId
      ? settleCapabilityExecutionRecord(admitted, settlement)
      : execution,
  );
  const group = capabilityExecutions.filter((execution) =>
    execution.callId === call.callId && execution.invocationAttempt === call.activationCount,
  );
  if (group.some((execution) => execution.status === "running")) {
    return { ...state, capabilityExecutions };
  }
  const operationSupervision = replayRoleOperationSupervisionEvidence({
    settlements: projectOperationSupervisionSettlements(capabilityExecutions),
    interventions: [],
  });
  if (!operationSupervision) throw new Error("operation_supervision_state_invalid");
  return {
    ...state,
    capabilityExecutions,
    operationSupervision,
    calls: replaceCall(state.calls, {
      ...call,
      status: "active",
      activationCount: call.activationCount + 1,
    }),
  };
}
