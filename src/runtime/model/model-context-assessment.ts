import { projectProviderEstimateMessages } from "./provider-estimate-messages.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { projectBoundCheckpoints } from "../context/super-checkpoint-references.js";
import { projectHistoricalHandoffs } from "../context/super-historical-evidence.js";
import { assessOptionalProviderProjection, assessProviderSupplement } from "./optional-provider-assessment.js";
import { assessRequestMessagesBudget, resolveRequestBudgetInputTokens, type RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import { resolveReservedInputTarget } from "./context-compaction-budget-measurement.js";
import { projectBoundExecutionPreviews } from "../context/request-tool-results-message-binding.js";
import { projectBoundWorkerContent } from "../context/super-worker-content-references.js";
import { projectToolMediaMessages } from "../context/tool-media-projection.js";
import type { RequestModelInvocationView } from "../request/contracts.js";
import { countModelInputTokens } from "./input-token-count.js";
import { isModelStepCompactionEligible, type ResolvedModelContextAdmission } from "./model-context-budget.js";
import type { ModelStepInvocationInput } from "./model-step-port.js";

/** Bind counting and delivery to the same candidate, including a smaller provider retry. */
export function projectProviderFormat(
  params: Pick<ModelStepInvocationInput<unknown>, "modelStep" | "format" | "contextCompaction" | "contextRetention">,
  messages: readonly ChatMessage[],
): Pick<ModelStepInvocationInput<unknown>, "format"> {
  const controller = isModelStepCompactionEligible(params) ? params.contextCompaction : undefined;
  const reference = controller?.optionalReference;
  const withReference = !!reference?.variant && messages.includes(reference.message);
  if (controller?.checkpointVariant?.matches(messages))
    return { format: controller.checkpointVariant.format(withReference, messages) };
  if (reference?.variant && withReference)
    return { format: reference.variant.format };
  return params.format === undefined ? {} : { format: params.format };
}

/** Measures every candidate through the same media, provider-count and estimate path. */
export function createModelContextAssessment(input: {
  request: RequestModelInvocationView;
  params: Pick<ModelStepInvocationInput<unknown>, "modelStep" | "format" | "promptCacheBoundaryBeforeMessage" | "contextCompaction" | "contextRetention" | "structuredOutputRepair">;
  admission: ResolvedModelContextAdmission;
  invocationTailMessages?: readonly ChatMessage[];
  assertCurrent(): void;
  abortSignal?: AbortSignal;
  targetInputTokens?: number;
  onEvent?: (name: string, extra?: Record<string, unknown>) => void;
}) {
  const { request, params, admission, assertCurrent } = input;
  const controller = isModelStepCompactionEligible(params) ? params.contextCompaction : undefined;
  const reference = controller?.optionalReference;
  const measuredViews = new WeakMap<RequestMessagesBudgetAssessment, ChatMessage[]>();
  const projectWire = (messages: readonly ChatMessage[]) => [
    ...projectToolMediaMessages({
      messages: messages.map(projectBoundExecutionPreviews),
      store: request.toolResources?.media, modelStep: params.modelStep,
      supportsImages: admission.invocation.profile.capabilities.inputModalities.includes("image"),
    }),
    ...(input.invocationTailMessages?.map(projectBoundExecutionPreviews) ?? []),
  ];
  const projectBase = (messages: readonly ChatMessage[]) => controller?.projectProviderMessages?.(messages) ?? messages;
  const projectCandidate = (messages: ChatMessage[]) => {
    const rendered = projectBoundWorkerContent(messages, request.requestId, params.modelStep);
    const shared = projectBoundCheckpoints(rendered, request.requestId);
    return projectHistoricalHandoffs(shared, request.requestId);
  };
  const projectEnvelope = (messages: readonly ChatMessage[], assessment: RequestMessagesBudgetAssessment) => {
    const view = measuredViews.get(assessment) ?? projectCandidate(projectWire(projectBase(messages)));
    reference?.onDelivery?.(view.includes(reference.message), view);
    const variant = controller?.checkpointVariant;
    variant?.onDelivery(variant.matches(view), view);
    return view;
  };
  const countWire = async (projected: ChatMessage[], abortSignal: AbortSignal) => {
    assertCurrent();
    abortSignal.throwIfAborted();
    const wire = projectProviderFormat(params, projected);
    const effectiveFormat = wire.format ?? admission.effectiveFormat;
    const measuredInputTokens = await countModelInputTokens({
      onEvent: input.onEvent,
      request,
      invocation: admission.invocation,
      modelStep: params.modelStep,
      messages: projected,
      abortSignal,
      ...(params.promptCacheBoundaryBeforeMessage
        ? { promptCacheBoundaryBeforeMessage: params.promptCacheBoundaryBeforeMessage } : {}),
      ...wire,
      ...(params.structuredOutputRepair ? { structuredOutputRepair: params.structuredOutputRepair } : {}),
    });
    assertCurrent();
    abortSignal.throwIfAborted();
    return assessRequestMessagesBudget({
      messages: projectProviderEstimateMessages({
        messages: projected, modelStep: params.modelStep, modelPolicy: request.modelPolicy,
        format: wire.format, structuredOutputRepair: params.structuredOutputRepair,
      }, admission.invocation),
      ...(isSchemaFormat(effectiveFormat)
        ? { format: { schema: effectiveFormat.schema } }
        : {}),
      budget: admission.budget,
      ...(measuredInputTokens !== undefined ? { measuredInputTokens } : {}),
    });
  };
  // Keep the original messages for later offers. Only the selected candidate's counted view is sent.
  const countCandidate = async (messages: ChatMessage[], signal: AbortSignal) => {
    const projected = projectCandidate(messages);
    const assessment = await countWire(projected, signal);
    measuredViews.set(assessment, projected);
    return assessment;
  };
  const assess = async (messages: readonly ChatMessage[], stepSignal?: AbortSignal) => {
    const parent = input.abortSignal ?? request.abortSignal;
    const signal = stepSignal ? AbortSignal.any([parent, stepSignal]) : parent;
    assertCurrent();
    signal.throwIfAborted();
    const base = projectBase(messages);
    const optional = controller?.projectOptionalProviderContext?.(base);
    // A larger optional input can fail provider counting. Keep cancellation and supersession fatal.
    const tryCount = (messages: ChatMessage[]) => countCandidate(messages, signal).catch(() => {
      assertCurrent();
      signal.throwIfAborted();
      return undefined;
    });
    // Try once against all existing evidence. An optional addition must never evict a row
    // or trigger compaction. A newly compacted input gets its own fresh assessment.
    const canShareWithInvocation = !reference?.requiredProfileId || reference.requiredProfileId === admission.invocation.profile.id;
    let offer = canShareWithInvocation ? reference : undefined;
    const count = async (candidate: readonly ChatMessage[]) => {
      const messages = projectWire(candidate);
      if (offer) {
        const current = offer;
        offer = undefined;
        const index = messages.indexOf(current.after);
        if (index >= 0) {
          const withReference = [...messages.slice(0, index + 1), current.message, ...messages.slice(index + 1)];
          const projected = current.projectHistory?.(withReference) ?? withReference;
          const full = current.variant?.project(projected) ?? projected;
          const assessment = await tryCount(full);
          if (assessment?.fits && resolveRequestBudgetInputTokens(assessment.budget) <=
              resolveReservedInputTarget(assessment, current.nextStepReserveTokens, input.targetInputTokens)) {
            return { messages: full, assessment };
          }
        }
      }
      return { messages, assessment: await countCandidate(messages, signal) };
    };
    const tryCountOffer = async (candidate: readonly ChatMessage[]) => {
      const messages = projectWire(candidate);
      const assessment = await tryCount(messages);
      return assessment && { messages, assessment };
    };
    const selected = optional
      ? await assessOptionalProviderProjection(optional, count, input.targetInputTokens, tryCountOffer)
      : await count(base);
    const admitted = await assessProviderSupplement(selected, optional?.supplement, tryCount, input.targetInputTokens);
    return admitted.assessment;
  };
  const hasOptionalProviderProjection = (messages: readonly ChatMessage[]) =>
    !!reference || !!controller?.projectOptionalProviderContext?.(projectBase(messages));
  return { assess, projectEnvelope, hasOptionalProviderProjection, assessProviderMessages: countWire };
}

function isSchemaFormat(
  format: "json" | Record<string, unknown> | undefined,
): format is Record<string, unknown> & { schema: unknown } {
  return (
    typeof format === "object" &&
    format !== null &&
    Object.prototype.hasOwnProperty.call(format, "schema")
  );
}
