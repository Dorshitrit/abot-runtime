import type { ModelTokenEstimationConfig } from "../../../model-gateway/types.js";
import type { RequestContextBudget } from "../../context/request-context-contracts.js";
import {
  estimateAsciiCharacterTokens,
  estimateAsciiCharactersForTokens,
  estimateNonAsciiByteTokens,
  estimateTextTokens,
} from "../../context/token-estimator.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import type { RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import { EXECUTION_AGENT_DECISION_MODEL_STEP } from "./contracts.js";
import {
  readExecutionResultTextFields,
  type ExecutionResultTextField,
  type ExecutionResultWindow,
} from "../../context/execution-result-window.js";

/**
 * One capability result may show the agent at most this share of the decision model's context
 * window. A larger result cannot be read whole in any window state, so the text beyond the budget
 * is not shown. Results that each fit are never cut for their combined size; a batch that does not
 * fit together is compacted by the model boundary.
 */
export const EXECUTION_RESULT_BUDGET_CONTEXT_WINDOW_SHARE = 0.5;

export type ExecutionResultBudget = Readonly<{
  tokens: number;
  tokenEstimation?: ModelTokenEstimationConfig;
}>;

type ResultBudgetRequest = Pick<
  Parameters<typeof resolveModelContextBudget>[0],
  "runnerConfig" | "agentMode" | "modelPreference" | "modelPolicy"
>;

export function projectExecutionResultBudget(budget: RequestContextBudget): ExecutionResultBudget {
  return Object.freeze({
    tokens: Math.floor(budget.contextWindowTokens * EXECUTION_RESULT_BUDGET_CONTEXT_WINDOW_SHARE),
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

/** Every Execution Agent consumer bounds results by the decision model's window, so one result has one view. */
export function resolveExecutionResultBudget(request: ResultBudgetRequest): ExecutionResultBudget {
  return projectExecutionResultBudget(resolveExecutionDecisionContextBudget(request));
}

/** The budget in plain ASCII characters. Other text costs more per character, so this is an upper bound. */
export function projectExecutionResultBudgetCharacters(budget: ExecutionResultBudget): number {
  return estimateAsciiCharactersForTokens(budget.tokens, budget.tokenEstimation);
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

/**
 * The window of one result whose text exceeds the budget, or undefined when its text is shown
 * whole. The result's text fields share the budget in order: text is shown while it fits, the
 * first text that does not fit is cut, and later text of that result is not shown.
 */
export function allocateExecutionResultWindow(
  execution: RoleCapabilityExecution,
  budget: ExecutionResultBudget,
): ExecutionResultWindow | undefined {
  const shownByField: Partial<Record<ExecutionResultTextField, number>> = {};
  let remainingTokens = budget.tokens;
  let shownCharacters = 0;
  let totalCharacters = 0;
  for (const { field, text } of readExecutionResultTextFields(execution.exactResult)) {
    const shown = selectPrefixWithinTokens(text, remainingTokens, budget.tokenEstimation);
    remainingTokens = isWholeText(shown, text)
      ? remainingTokens - estimateTextTokens(shown, budget.tokenEstimation)
      : 0;
    shownByField[field] = shown.length;
    shownCharacters += shown.length;
    totalCharacters += text.length;
  }
  if (shownCharacters === totalCharacters) return undefined;
  return Object.freeze({ shownByField: Object.freeze(shownByField), shownCharacters, totalCharacters });
}

function isWholeText(shown: string, text: string): boolean {
  return shown.length === text.length;
}

/** Longest prefix of whole code points that the estimator counts within the given tokens. */
function selectPrefixWithinTokens(
  text: string,
  tokens: number,
  config: ModelTokenEstimationConfig | undefined,
): string {
  if (estimateTextTokens(text, config) <= tokens) return text;
  let asciiCharacters = 0;
  let nonAsciiBytes = 0;
  let end = 0;
  // Mirrors estimateTextTokens one code point at a time, so the cut costs one pass.
  for (const character of text) {
    if (character.codePointAt(0)! <= 0x7f) asciiCharacters += 1;
    else nonAsciiBytes += Buffer.byteLength(character, "utf8");
    const prefixTokens =
      estimateAsciiCharacterTokens(asciiCharacters, config) + estimateNonAsciiByteTokens(nonAsciiBytes, config);
    if (prefixTokens > tokens) break;
    end += character.length;
  }
  return text.slice(0, end);
}
