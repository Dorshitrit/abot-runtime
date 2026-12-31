import { resolveAvailableOutputGain } from "../../model-gateway/policy/output-headroom.js";
import { isCompactionStep, ModelOutputIncompleteError } from "./provider-completion.js";
import { isDeepStrictEqual } from "node:util";
import type { ChatMessage } from "../../model-gateway/types.js";
import { PROVIDER_CONTEXT_OVERFLOW, providerContextOverflowMarker } from "../../model-gateway/protocol/provider-context-overflow.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { RequestModelInvocationView } from "../request/contracts.js";
import { ModelInputBudgetExceededError, resolveRequestBudgetInputTokens, type RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import { admitCompactedContext, isCompactedEnvelopeAdmissible } from "./context-compaction-admission.js";
import type { ModelStepContextCompactionController } from "./context-compaction-contracts.js";
import type { ContextCompactionIdentity } from "./context-compaction-diagnostics.js";
import { createModelContextAssessment } from "./model-context-assessment.js";
import type { ResolvedModelContextAdmission } from "./model-context-budget.js";
import type { ModelStepInvocationInput } from "./model-step-port.js";
import { awaitModelStepWork } from "./model-step-acceptance.js";
import { buildModelRepairAttemptMessages } from "./repair-prompts.js";
import { isCompactionSteeringSuperseded } from "./model-step-steering.js";

/** One extra provider call for a logical step; steering cannot replenish this allowance. */
export class ProviderContextRecovery {
  private attempted = false;

  async invoke<T>(input: Readonly<{
    messages: ChatMessage[];
    invoke(messages: ChatMessage[]): Promise<T>;
    recover?: (signal: AbortSignal, cutoff?: ModelOutputIncompleteError) => Promise<ChatMessage[]>;
    reconsider(signal: AbortSignal): Promise<ChatMessage[] | undefined>;
    inspectCutoff?(result: T): ModelOutputIncompleteError | undefined;
    onOutputRetry?(response: T): void;
    signal: AbortSignal;
    identity: Readonly<{ requestId: string; modelStep: string; invocationId: string }>;
  }>): Promise<T> {
    input.signal.throwIfAborted();
    let response: T;
    try {
      response = await input.invoke(input.messages);
    } catch (error) {
      input.signal.throwIfAborted();
      if (!this.canRecover(error, input.recover)) throw error;
      this.attempted = true;
      traceDebug("runtime.model", "context_overflow.recovery_started", input.identity);
      const messages = await awaitModelStepWork(() => input.recover!(input.signal), input.signal);
      input.signal.throwIfAborted();
      traceDebug("runtime.model", "context_overflow.retry", input.identity);
      // Deliberately outside another recovery catch: a second overflow is terminal.
      return input.invoke(messages);
    }

    input.signal.throwIfAborted();
    if (this.attempted) return response;
    const cutoff = input.inspectCutoff?.(response);
    if (!cutoff) return response;
    this.attempted = true;
    let messages: ChatMessage[] | undefined;
    if (input.recover) {
      try {
        messages = await awaitModelStepWork(() => input.recover!(input.signal, cutoff), input.signal);
      } catch (error) {
        input.signal.throwIfAborted();
        if (error !== cutoff) throw error;
      }
    }
    const strategy = messages ? "reduced_input" : "reconsider";
    messages ??= await awaitModelStepWork(() => input.reconsider(input.signal), input.signal);
    input.signal.throwIfAborted();
    if (!messages) return response;
    input.onOutputRetry?.(response);
    traceDebug("runtime.model", "output_incomplete.retry", { ...input.identity, strategy });
    return input.invoke(messages);
  }

  private canRecover(error: unknown, recover: unknown): boolean {
    if (this.attempted) return false;
    if (typeof recover !== "function") return false;
    return providerContextOverflowMarker(error) === PROVIDER_CONTEXT_OVERFLOW;
  }
}

export type ProviderRetry = { kind: "output_limit" } | { kind: "reasoning_loop"; instruction: string };

/** Preserve delivered evidence and measure the retry with its original format and deadline. */
export async function admitProviderRetry(input: {
  retry: ProviderRetry;
  tailLength: number;
  requestId: string;
  modelStep: string;
  sentMessages: readonly ChatMessage[];
  promptCacheBoundaryBeforeMessage?: ChatMessage;
  assessProviderMessages(messages: ChatMessage[], signal: AbortSignal): Promise<RequestMessagesBudgetAssessment>;
  signal: AbortSignal;
  assertCurrent(): void;
}): Promise<ChatMessage[] | undefined> {
  input.assertCurrent();
  const messages = input.retry.kind === "output_limit"
    ? buildModelRepairAttemptMessages(
        input.sentMessages,
        "The previous response was cut off at the output token limit. Return a shorter, complete response that preserves the required content and format.",
        input.promptCacheBoundaryBeforeMessage,
      )
    : [...input.sentMessages];
  if (input.retry.kind === "reasoning_loop") {
    // Keep any caller-owned invocation tail last. Never copy the abandoned reasoning.
    messages.splice(messages.length - input.tailLength, 0, { role: "system", content: input.retry.instruction });
  }
  const assessment = await input.assessProviderMessages(messages, input.signal).catch(error => {
    input.signal.throwIfAborted();
    input.assertCurrent();
    if (!(error instanceof Error) || error.name === "AbortError" || isCompactionSteeringSuperseded(error)) throw error;
    const event = input.retry.kind === "output_limit"
      ? "output_incomplete.reconsider_measurement_failed" : "provider_stream.retry_measurement_failed";
    traceDebug("runtime.model", event, {
      requestId: input.requestId, modelStep: input.modelStep, errorType: error.name,
    });
    return undefined;
  });
  input.assertCurrent();
  return assessment?.fits ? messages : undefined;
}

/** Rebuild and readmit the whole consumer envelope before any decision is accepted. */
export function createProviderContextRecoveryPreparation(input: Readonly<{
  request: RequestModelInvocationView;
  params: ModelStepInvocationInput<unknown>;
  admission: ResolvedModelContextAdmission;
  messages: readonly ChatMessage[];
  assessment: RequestMessagesBudgetAssessment;
  sentMessages: readonly ChatMessage[];
  invocationTailMessages?: readonly ChatMessage[];
  controller: ModelStepContextCompactionController;
  assertCurrent(): void;
  identity: ContextCompactionIdentity;
  onEvent?: (name: string, extra?: Record<string, unknown>) => void;
}>): (signal: AbortSignal, cutoff?: ModelOutputIncompleteError) => Promise<ChatMessage[]> {
  return async (signal, cutoff) => {
    const assertCurrent = () => {
      signal.throwIfAborted();
      input.assertCurrent();
    };
    assertCurrent();
    const rejectedInputTokens = resolveRequestBudgetInputTokens(input.assessment.budget);
    let targetInputTokens = Math.max(0, Math.min(
      Math.floor(rejectedInputTokens * 0.75),
      input.assessment.budget.availableInputTokens,
      input.assessment.budget.compactionTriggerInputTokens - 1,
    ));
    if (cutoff) {
      const availableGain = resolveAvailableOutputGain({
        invocation: input.admission.invocation, policy: input.request.modelPolicy,
        measuredInputTokens: input.assessment.budget.measuredInputTokens,
        providerInputTokens: cutoff.providerInputTokens, providerOutputTokens: cutoff.providerOutputTokens,
      });
      if (availableGain === undefined) throw cutoff;
      // Neither a decision nor a writer's incomplete prefix predicts the missing output.
      // Admission still requires a strictly smaller measured provider input.
      targetInputTokens = rejectedInputTokens - 1;
    }
    const originalMessages = JSON.stringify(input.messages);
    const originalMeasured = input.assessment.budget.measuredInputTokens !== undefined;
    const measurement = createModelContextAssessment({
      onEvent: input.onEvent,
      request: input.request, params: input.params, admission: input.admission,
      invocationTailMessages: input.invocationTailMessages,
      assertCurrent, abortSignal: signal, targetInputTokens,
    });
    // New evidence goes through compaction. A verified checkpoint
    // with no new sources can free space through its optional view alone.
    if (measurement.hasOptionalProviderProjection(input.messages) &&
        (!cutoff || input.controller.hasExhaustedVerifiedCompactionSources?.(input.messages) === true)) {
      const assessment = await measurement.assess(input.messages, signal);
      assertCurrent();
      if (cutoff && assessment.budget.measuredInputTokens === undefined) throw cutoff;
      if (isCompactedEnvelopeAdmissible(assessment, input.assessment, targetInputTokens)) {
        const projected = measurement.projectEnvelope(input.messages, assessment);
        if (!isDeepStrictEqual(projected, input.sentMessages)) return projected;
      }
    }
    const admitted = await admitCompactedContext({
      messages: input.messages, assessment: input.assessment, controller: input.controller,
      assess: async (messages, stepSignal) => {
        assertCurrent();
        stepSignal?.throwIfAborted();
        if (JSON.stringify(messages) === originalMessages) return input.assessment;
        const candidate = await measurement.assess(messages, stepSignal);
        if ((candidate.budget.measuredInputTokens !== undefined) !== originalMeasured)
          throw cutoff ?? new Error("context_compaction_recovery_measurement_changed");
        return candidate;
      },
      assertCurrent, assertNotAborted: assertCurrent, abortSignal: signal,
      identity: input.identity, onEvent: input.onEvent,
      providerOverflowRepair: {
        reason: cutoff ? "provider_output_incomplete" : "provider_context_overflow", originalInputTokens: rejectedInputTokens,
        candidateInputTokens: rejectedInputTokens, targetInputTokens,
      },
    }).catch((error: unknown) => {
      assertCurrent();
      if (cutoff && isUnreducedRecoveryInput(error, input.identity.modelStep)) throw cutoff;
      throw error;
    });
    assertCurrent();
    return measurement.projectEnvelope(admitted.messages, admitted.assessment);
  };
}

function isUnreducedRecoveryInput(error: unknown, consumer: string): boolean {
  // Failing a stricter recovery target leaves the already admitted input usable.
  if (error instanceof ModelOutputIncompleteError) return isCompactionStep(error.modelStep);
  if (error instanceof ModelInputBudgetExceededError)
    return isCompactionStep(error.modelStep) || (error.modelStep === consumer &&
      error.message === "context_compaction_envelope_exceeds_available_input");
  if (!(error instanceof Error)) return false;
  return error.message === "context_compaction_sources_empty" || error.message === "context_compaction_projection_not_reduced";
}
