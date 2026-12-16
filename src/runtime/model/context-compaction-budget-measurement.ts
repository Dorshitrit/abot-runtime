import type { RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import { resolveRequestBudgetInputTokens } from "../context/request-context-budget.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelStepCompactionPreparationContext } from "./context-compaction-contracts.js";
import { compactionMeasurement, type ContextCompactionDiagnostics } from "./context-compaction-diagnostics.js";

/** Measure the fixed input with the same schema, provider projection and counter as final admission. */
export function createCheckpointBudgetMeasurement(
  assess: (messages: readonly ChatMessage[]) => Promise<RequestMessagesBudgetAssessment>,
  assertNotAborted: () => void,
  diagnostics: ContextCompactionDiagnostics,
  nextStepReserveTokens: number | undefined,
  recoveryTarget?: number,
): ModelStepCompactionPreparationContext["measureCheckpointBudget"] {
  if (nextStepReserveTokens === undefined) return undefined;
  return async (messages) => {
    assertNotAborted();
    const assessment = await assess(messages);
    assertNotAborted();
    const { budget } = assessment;
    const projection = {
      fixedInputTokens: resolveRequestBudgetInputTokens(budget),
      availableInputTokens: Math.min(budget.availableInputTokens, recoveryTarget ?? Infinity),
      targetInputTokens: resolveReservedInputTarget(assessment, nextStepReserveTokens, recoveryTarget),
    };
    diagnostics.trace("checkpoint_budget", {
      ...projection, ...compactionMeasurement(assessment), nextStepReserveTokens,
    });
    return projection;
  };
}

/** Optional writing target that leaves room for the next step within the hard consumer budget. */
export function resolveReservedInputTarget(
  assessment: RequestMessagesBudgetAssessment,
  nextStepReserveTokens: number,
  recoveryTarget?: number,
): number {
  const { budget } = assessment;
  const admissionLimit = budget.availableInputTokens;
  return Math.max(0, Math.min(admissionLimit - nextStepReserveTokens, recoveryTarget ?? Infinity));
}

/** Apply any stricter target from the provider to the measured full consumer input. */
export function assessCompactionConsumer(
  assess: NonNullable<ModelStepCompactionPreparationContext["assessConsumerInput"]>,
  targetInputTokens?: number,
): NonNullable<ModelStepCompactionPreparationContext["assessConsumerInput"]> {
  if (targetInputTokens === undefined) return assess;
  return async (messages, signal) => {
    const assessment = await assess(messages, signal);
    const availableInputTokens = Math.min(assessment.budget.availableInputTokens, targetInputTokens);
    return {
      fits: assessment.fits && resolveRequestBudgetInputTokens(assessment.budget) <= availableInputTokens,
      budget: { ...assessment.budget, availableInputTokens },
    };
  };
}
