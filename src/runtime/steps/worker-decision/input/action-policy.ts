import { WORKER_DECISION_ACTIONS, type WorkerDecision } from "../contracts.js";

export function resolveWorkerDecisionAllowedActions(
  params: Readonly<{
    capabilityExecutionPending: boolean;
    capabilitySelectionRejectionPresent: boolean;
    canInvokeSingleCapability: boolean;
    canInvokeCapabilityBatch: boolean;
    evidenceAssessmentRequiresExecution?: boolean;
  }>,
): readonly WorkerDecision["action"][] {
  const canReturnResult =
    !params.capabilityExecutionPending &&
    !params.capabilitySelectionRejectionPresent &&
    !params.evidenceAssessmentRequiresExecution;

  return Object.freeze([
    ...(canReturnResult ? [WORKER_DECISION_ACTIONS[0]] : []),
    WORKER_DECISION_ACTIONS[1],
    ...(params.canInvokeSingleCapability ? [WORKER_DECISION_ACTIONS[2]] : []),
    ...(params.canInvokeCapabilityBatch ? [WORKER_DECISION_ACTIONS[3]] : []),
  ]);
}
