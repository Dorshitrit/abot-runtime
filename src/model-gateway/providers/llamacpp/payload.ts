import { isFiniteReasoningBudgetTokens, type ModelReasoningBudget } from "../../../shared/model-reasoning.js";
import { resolveModelGatewayFormat } from "../../structured-output/format-contract.js";
import type { ResolvedModelInvocation } from "../../types.js";
import { localReasoningInstructions } from "../../policy/local-reasoning-instructions.js";
import type { ModelProviderInvocationParams } from "../contracts.js";
import { projectLlamaCppMessages } from "./message-projection.js";
import { projectLlamaCppFormat } from "./schema-format.js";
import { projectResolvedModelParameters } from "../parameter-projection.js";

function nativeReasoningBudgetTokens(budget: ModelReasoningBudget): number {
  if (budget.mode === "server-default") return -1;
  if (!isFiniteReasoningBudgetTokens(budget.tokens)) throw new TypeError("llamacpp_reasoning_budget_invalid");
  return budget.tokens;
}

export type LlamaCppChatPayload = Record<string, unknown> & { messages: Record<string, unknown>[] };

export function buildLlamaCppChatPayload(
  { requestBody, invocation, endpoint }: Pick<ModelProviderInvocationParams, "requestBody" | "invocation" | "endpoint">,
): LlamaCppChatPayload {
  const reasoning = projectLlamaCppReasoningControls(invocation);
  const payload: LlamaCppChatPayload = {
    model: invocation.model,
    messages: projectLlamaCppMessages(requestBody, projectLlamaCppInstructions(invocation, reasoning), endpoint),
    stream: true,
    stream_options: { include_usage: true },
    reasoning_format: "deepseek",
    ...reasoning,
  };
  const generation = invocation.profile.generation;
  if (typeof generation.temperature === "number" && Number.isFinite(generation.temperature)) {
    payload.temperature = generation.temperature;
  }
  if (typeof generation.topP === "number" && Number.isFinite(generation.topP)) {
    payload.top_p = generation.topP;
  }
  projectResolvedModelParameters(payload, "llamacpp", invocation.parameters);
  const format = projectLlamaCppFormat(resolveModelGatewayFormat(requestBody.format, invocation.format));
  if (format) payload.response_format = format;
  return payload;
}

type LlamaCppReasoningControls = {
  reasoning_effort?: ResolvedModelInvocation["think"];
  chat_template_kwargs?: { enable_thinking: boolean };
  reasoning_budget_tokens?: number;
};

function projectLlamaCppReasoningControls(invocation: ResolvedModelInvocation): LlamaCppReasoningControls {
  const controls: LlamaCppReasoningControls = {};
  if (invocation.think !== undefined) {
    if (invocation.parameters?.fields.reasoning_effort?.reasoningMode !== "toggle")
      controls.reasoning_effort = invocation.think;
    controls.chat_template_kwargs = { enable_thinking: invocation.think !== "none" };
  }
  const thinkingIsDisabled = invocation.think === "none";
  if (thinkingIsDisabled) {
    if (invocation.parameters?.controls.thinking_budget?.mode !== "omit") controls.reasoning_budget_tokens = 0;
    return controls;
  }
  if (invocation.reasoningBudget) {
    controls.reasoning_budget_tokens = nativeReasoningBudgetTokens(invocation.reasoningBudget);
    controls.chat_template_kwargs = { enable_thinking: true };
  }
  return controls;
}

export function projectLlamaCppInstructions(
  invocation: ResolvedModelInvocation,
  controls = projectLlamaCppReasoningControls(invocation),
): string[] {
  const enabled = controls.chat_template_kwargs?.enable_thinking === true && controls.reasoning_budget_tokens !== 0;
  return localReasoningInstructions(invocation, enabled);
}
