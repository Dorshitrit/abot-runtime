import type { ChatMessage } from "../../model-gateway/types.js";
import { assessOptionalProviderProjection } from "./optional-provider-assessment.js";
import { assessRequestMessagesBudget, type RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";
import { projectToolMediaMessages } from "../context/tool-media-projection.js";
import type { RequestModelInvocationView } from "../request/contracts.js";
import { countModelInputTokens } from "./input-token-count.js";
import { isModelStepCompactionEligible, type ResolvedModelContextAdmission } from "./model-context-budget.js";
import type { ModelStepInvocationInput } from "./model-step-port.js";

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
  const calibrationInstructions = (admission.invocation.instructions ?? [])
    .map((instruction) => instruction.trim())
    .filter((instruction) => instruction.length > 0);
  const effectiveFormat = admission.effectiveFormat;
  const controller = isModelStepCompactionEligible(params) ? params.contextCompaction : undefined;
  const measuredViews = new WeakMap<RequestMessagesBudgetAssessment, ChatMessage[]>();
  const projectWire = (messages: readonly ChatMessage[]) => [
    ...projectToolMediaMessages({
      messages, store: request.toolResources?.media, modelStep: params.modelStep,
      supportsImages: admission.invocation.profile.capabilities.inputModalities.includes("image"),
    }),
    ...(input.invocationTailMessages ?? []),
  ];
  const projectBase = (messages: readonly ChatMessage[]) => controller?.projectProviderMessages?.(messages) ?? messages;
  const projectEnvelope = (messages: readonly ChatMessage[], assessment: RequestMessagesBudgetAssessment) =>
    measuredViews.get(assessment) ?? projectWire(projectBase(messages));
  const countWire = async (projected: ChatMessage[], abortSignal: AbortSignal) => {
    assertCurrent();
    abortSignal.throwIfAborted();
    const measuredInputTokens = await countModelInputTokens({
      onEvent: input.onEvent,
      request,
      invocation: admission.invocation,
      modelStep: params.modelStep,
      messages: projected,
      abortSignal,
      ...(params.promptCacheBoundaryBeforeMessage
        ? { promptCacheBoundaryBeforeMessage: params.promptCacheBoundaryBeforeMessage } : {}),
      ...(params.format !== undefined ? { format: params.format } : {}),
      ...(params.structuredOutputRepair ? { structuredOutputRepair: params.structuredOutputRepair } : {}),
    });
    assertCurrent();
    abortSignal.throwIfAborted();
    return assessRequestMessagesBudget({
      messages:
        calibrationInstructions.length > 0
          ? [
              {
                role: "system" as const,
                content: calibrationInstructions.join("\n"),
              },
              ...projected,
            ]
          : projected,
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
    if (!optional) return countWire(projectWire(base), signal);
    const selected = await assessOptionalProviderProjection(optional, async candidate => {
      const messages = projectWire(candidate);
      return { messages, assessment: await countWire(messages, signal) };
    }, input.targetInputTokens);
    measuredViews.set(selected.assessment, selected.messages);
    return selected.assessment;
  };
  const hasOptionalProviderProjection = (messages: readonly ChatMessage[]) =>
    !!controller?.projectOptionalProviderContext?.(projectBase(messages));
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
