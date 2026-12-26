import type { ModelTokenEstimationConfig } from "../../../model-gateway/types.js";
import type { RequestContextBudget } from "../../context/request-context-contracts.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import type { RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import { EXECUTION_AGENT_DECISION_MODEL_STEP } from "./contracts.js";

export type ExecutionResultBudget = Readonly<{
  tokens: number;
  tokenEstimation?: ModelTokenEstimationConfig;
}>;

type ResultBudgetRequest = Pick<
  Parameters<typeof resolveModelContextBudget>[0],
  "runnerConfig" | "agentMode" | "modelPreference" | "modelPolicy"
>;

/** Limits for requested excerpts and table pages only. Full receipts go through model admission. */
export function projectExecutionExcerptBudget(budget: RequestContextBudget): ExecutionResultBudget {
  return Object.freeze({
    tokens: Math.floor(budget.contextWindowTokens * 0.5),
    ...(budget.tokenEstimation ? { tokenEstimation: budget.tokenEstimation } : {}),
  });
}

export function resolveExecutionDecisionContextBudget(request: ResultBudgetRequest): RequestContextBudget {
  return resolveModelContextBudget({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: EXECUTION_AGENT_DECISION_MODEL_STEP,
    ...(request.modelPreference ? { modelPreference: request.modelPreference } : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
  });
}

export function resolveExecutionExcerptBudget(request: ResultBudgetRequest): ExecutionResultBudget {
  return projectExecutionExcerptBudget(resolveExecutionDecisionContextBudget(request));
}

/** One batch is the executions that one decision requested, in requested order. */
export function groupExecutionsByDecision(
  executions: readonly RoleCapabilityExecution[],
): readonly (readonly RoleCapabilityExecution[])[] {
  const groups: RoleCapabilityExecution[][] = [];
  for (const execution of executions) {
    const current = groups.at(-1);
    if (current?.[0]?.invocationAttempt === execution.invocationAttempt) current.push(execution);
    else groups.push([execution]);
  }
  return groups;
}
