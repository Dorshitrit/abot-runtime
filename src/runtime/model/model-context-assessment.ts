import { projectProviderEstimateMessages } from "./provider-estimate-messages.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { assessOptionalProviderProjection } from "./optional-provider-assessment.js";
import { assessRequestMessagesBudget, resolveRequestBudgetInputTokens, type RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import { resolveReservedInputTarget } from "./context-compaction-budget-measurement.js";
import { projectBoundExecutionPreviews } from "../context/request-tool-results-message-binding.js";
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
    return { format: controller.checkpointVariant.format(withReference) };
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
  const projectEnvelope = (messages: readonly ChatMessage[], assessment: RequestMessagesBudgetAssessment) => {
    const view = measuredViews.get(assessment) ?? projectWire(projectBase(messages));
    reference?.onDelivery?.(view.includes(reference.message), view);
    const variant = controller?.checkpointVariant;
    variant?.onDelivery(variant.matches(view));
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
  const assess = async (messages: readonly ChatMessage[], stepSignal?: AbortSignal) => {
    const parent = input.abortSignal ?? request.abortSignal;
    const signal = stepSignal ? AbortSignal.any([parent, stepSignal]) : parent;
    assertCurrent();
    signal.throwIfAborted();
    const base = projectBase(messages);
    const optional = controller?.projectOptionalProviderContext?.(base);
    // Try once against all existing evidence. An optional addition must never evict a row
    // or trigger compaction. A newly compacted input gets its own fresh assessment.
    let offer = reference;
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
          // A provider may reject the larger count request itself. The unchanged input must
          // still pass its own count, and cancellation or supersession always takes priority.
          const assessment = await countWire(full, signal).catch(() => {
            assertCurrent();
            signal.throwIfAborted();
            return undefined;
          });
          if (assessment?.fits && resolveRequestBudgetInputTokens(assessment.budget) <=
              resolveReservedInputTarget(assessment, current.nextStepReserveTokens, input.targetInputTokens)) {
            return { messages: full, assessment };
          }
        }
      }
      return { messages, assessment: await countWire(messages, signal) };
    };
    const selected = optional
      ? await assessOptionalProviderProjection(optional, count, input.targetInputTokens)
      : await count(base);
    measuredViews.set(selected.assessment, selected.messages);
    return selected.assessment;
  };
  const hasOptionalProviderProjection = (messages: readonly ChatMessage[]) =>
    !!reference || !!controller?.projectOptionalProviderContext?.(projectBase(messages));
  return { assess, projectEnvelope, hasOptionalProviderProjection };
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
