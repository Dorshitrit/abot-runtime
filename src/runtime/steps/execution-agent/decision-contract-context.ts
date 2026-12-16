import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ExecutionAgentDecisionContractOptions } from "./contracts.js";
import type { ExecutionAgentInstructionOptions } from "./prompt.js";

export const EXECUTION_DECISION_CONTRACT_KIND = "runtime_execution_decision_contract_v1";

/** Live eligibility remains request/call-local; the provider schema grants no authority. */
export function buildExecutionDecisionContractMessage(params: Readonly<{
  requestId: string;
  callId: string;
  activationCount: number;
  instructions: ExecutionAgentInstructionOptions;
  contract: ExecutionAgentDecisionContractOptions;
  remainingExecutions: number;
  /** Present only while capabilities are offered, so other decisions keep their exact contract. */
  resultBudgetCharacters?: number;
}>): ChatMessage {
  const { stableContract: _stable, ...instructions } = params.instructions;
  const contract = params.contract;
  return {
    role: "user",
    content: JSON.stringify({
      kind: EXECUTION_DECISION_CONTRACT_KIND,
      authority: "runtime_state",
      purpose: "current_decision_eligibility_and_limits",
      binding: {
        requestId: params.requestId,
        callId: params.callId,
        activationCount: params.activationCount,
      },
      presenceEffect: "no_new_user_intent_permission_work_or_completion_evidence",
      ...instructions,
      limits: {
        remainingCapabilityExecutions: Math.max(0, params.remainingExecutions),
        maxBatchCapabilityExecutions: contract.maxBatchCapabilityExecutions ?? 0,
        directResponseMaxLength: contract.directResponseMaxLength ?? null,
        ...projectResultBudgetLimit(contract, params.resultBudgetCharacters),
      },
      offered: {
        ...(contract.referenceAction ? { directActions: [contract.referenceAction.name] } : {}),
        capabilityIds: (contract.capabilities ?? []).map(({ capabilityId }) => capabilityId),
        toolSearch: contract.allowToolSearch === true,
        auditCriterionIds: contract.availableAuditCriterionIds ?? [],
        eligibleControlsEvidenceExecutionIds: contract.eligibleControlsEvidenceExecutionIds ?? [],
        workPlan: contract.workPlan ?? null,
        directResponseMemoryAuthoring: contract.directResponseMemoryAuthoring !== undefined,
      },
      omissionSemantics: "Only explicitly offered actions, IDs and fields are eligible. Omission grants no availability; the runtime validates this exact decision before execution.",
    }),
  };
}

function projectResultBudgetLimit(
  contract: ExecutionAgentDecisionContractOptions,
  resultBudgetCharacters: number | undefined,
) {
  if (resultBudgetCharacters === undefined) return {};
  if ((contract.capabilities ?? []).length === 0) return {};
  return { resultBudgetChars: resultBudgetCharacters };
}
