import { projectConfiguredStepMessages } from "../../config/runner/step-instructions.js";
import { assessRequestMessagesBudget } from "../../context/request-context-budget.js";
import { createModelContextAssessment } from "../../model/model-context-assessment.js";
import { traceDebug } from "../../observability/debug-logger.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveModelContextAdmission } from "../../model/model-context-budget.js";
import type { ExecutionCapabilityScope } from "./capability-scope.js";
import type { ExecutionAgentInput } from "./input.js";

type PressureState = {
  callId: string;
  scopeKey: string;
  deferred: boolean;
  measurement: Promise<boolean>;
};

const pressureByRequest = new WeakMap<RequestExecutionScope, PressureState>();

/** Keep a decision to defer for this call, even if the next scope is smaller. */
export function isExecutionMemoryAuthoringDeferred(request: RequestExecutionScope, callId: string): boolean {
  const state = pressureByRequest.get(request);
  return state?.callId === callId && state.deferred;
}

/** Measure only a change of scope that could move passive authoring to the separate response step. */
export async function shouldDeferExecutionMemoryAuthoring(
  request: RequestExecutionScope, callId: string, scope: ExecutionCapabilityScope, input: ExecutionAgentInput,
  assertCurrent: () => void,
): Promise<boolean> {
  if (!input.contract.directResponseMemoryAuthoring) return false;
  const current = pressureByRequest.get(request);
  if (current?.callId === callId && current.deferred) return true;
  const scopeKey = JSON.stringify([scope.capabilities.map(tool => tool.capabilityId).sort(), scope.codeModeOperationIds]);
  const state = current?.callId === callId && current.scopeKey === scopeKey ? current : {
    callId, scopeKey, deferred: false, measurement: measureDecisionPressure(request, callId, input, assertCurrent),
  };
  pressureByRequest.set(request, state);
  try {
    const deferred = await state.measurement;
    request.abortSignal.throwIfAborted();
    assertCurrent();
    state.deferred = deferred;
    return deferred;
  } catch (error) {
    if (pressureByRequest.get(request) === state) pressureByRequest.delete(request);
    throw error;
  }
}

async function measureDecisionPressure(
  request: RequestExecutionScope, callId: string, input: ExecutionAgentInput, assertCurrent: () => void,
): Promise<boolean> {
  const admission = resolveModelContextAdmission({
    ...request, modelStep: input.modelStep, requestFormat: input.format,
  });
  const { messages } = projectConfiguredStepMessages({
    runnerConfig: request.runnerConfig, modelStep: input.modelStep, messages: input.fixedContextMessages(),
  });
  const boundary = input.promptCacheBoundaryBeforeMessage;
  const { assess } = createModelContextAssessment({
    request, admission, params: {
      modelStep: input.modelStep, format: input.format,
      ...(boundary && messages.includes(boundary) ? { promptCacheBoundaryBeforeMessage: boundary } : {}),
    },
    assertCurrent: () => request.abortSignal.throwIfAborted(),
  });
  let fixedInputTokens: number | undefined;
  let availableInputTokens: number;
  try {
    const { budget } = await assess(messages);
    fixedInputTokens = budget.measuredInputTokens;
    availableInputTokens = budget.availableInputTokens;
  } catch {
    // A failed optional measurement must not gate the real decision's admission.
    request.abortSignal.throwIfAborted();
    availableInputTokens = assessRequestMessagesBudget({ budget: admission.budget, messages: [] }).budget.availableInputTokens;
  }
  assertCurrent();
  const deferred = fixedInputTokens !== undefined
    && availableInputTokens > 0 && fixedInputTokens > availableInputTokens / 2;
  traceDebug("runtime.execution-agent", "decision.fixed_context_budget", {
    requestId: request.requestId, callId, profileId: admission.invocation.profile.id,
    fixedInputTokens, availableInputTokens, deferred,
    measurement: fixedInputTokens === undefined ? "unavailable" : "provider_input_token_count",
  });
  return deferred;
}
