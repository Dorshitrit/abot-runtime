import {
  parseModelReasoningBudget,
  type ModelReasoningBudget,
} from "../src/shared/model-reasoning.js";

import { isRequestExecutionPolicyId, type RequestExecutionPolicyId } from "../src/shared/request-execution-policy.js";
import { parseSetupPromptCache } from "./runtime-setup-prompt-cache.js";
import { parseSetupReasoningSummary, type SetupReasoningSummary } from "../src/model-gateway/providers/openai/setup-reasoning-summary.js";

export type SetupModelOptions = Readonly<{
  executionPolicy?: RequestExecutionPolicyId;
  promptCache?: boolean;
  reasoningSummary?: SetupReasoningSummary;
  supportsThinking?: boolean;
  reasoningBudget?: ModelReasoningBudget;
}>;

export class SetupExecutionPolicyError extends Error {}

export function supportsSetupExecutionPolicy(provider: string): boolean {
  return provider === "ollama" || provider === "llamacpp";
}

/** Saved provider IDs are not adapter types. Check eligibility once the adapter is known. */
export function parseSetupExecutionPolicy(value: unknown, provider?: string): RequestExecutionPolicyId | undefined {
  if (value === undefined) return undefined;
  if (!isRequestExecutionPolicyId(value))
    throw new SetupExecutionPolicyError("The execution policy must be execution-agent-v1 or supervisor-worker-v1.");
  if (provider !== undefined && !supportsSetupExecutionPolicy(provider))
    throw new SetupExecutionPolicyError("Only Ollama and llama.cpp support choosing an execution policy during setup.");
  return value;
}

export function parseSetupModelOptions(body: Record<string, unknown>, provider?: string): SetupModelOptions {
  const executionPolicy = parseSetupExecutionPolicy(body.executionPolicy, provider);
  const promptCache = parseSetupPromptCache(body.promptCache);
  const reasoningSummary = parseSetupReasoningSummary(body.reasoningSummary);
  const supportsThinking = body.supportsThinking;
  if (supportsThinking !== undefined && typeof supportsThinking !== "boolean")
    throw new Error("Supports reasoning must be true or false.");
  const reasoningBudget = parseModelReasoningBudget(body.reasoningBudget);
  if (reasoningBudget !== undefined && supportsThinking !== true)
    throw new Error("Enable reasoning support before configuring its budget.");
  return {
    ...(executionPolicy !== undefined ? { executionPolicy } : {}),
    ...(promptCache !== undefined ? { promptCache } : {}),
    ...(reasoningSummary !== undefined ? { reasoningSummary } : {}),
    ...(supportsThinking !== undefined ? { supportsThinking } : {}),
    ...(reasoningBudget !== undefined ? { reasoningBudget } : {}),
  };
}

export function parseCliReasoningBudget(value: string): ModelReasoningBudget {
  const hasReasoningBudgetInput = value.trim().length > 0;
  if (!hasReasoningBudgetInput) throw new Error("A reasoning budget is required.");
  if (value === "server-default") return { mode: "server-default" };
  const budget = parseModelReasoningBudget({ mode: "tokens", tokens: Number(value) });
  if (!budget) throw new Error("A reasoning budget is required.");
  return budget;
}

export function buildSetupModelReasoning(
  provider: string,
  generation: Record<string, unknown>,
  options: SetupModelOptions,
): Record<string, unknown> {
  const validated = parseSetupModelOptions(options);
  if (validated.reasoningBudget && provider !== "llamacpp")
    throw new Error("A token reasoning budget requires a llama.cpp provider.");
  if (provider !== "llamacpp") return validated.supportsThinking === undefined
    ? {}
    : { supportsThinking: validated.supportsThinking };
  return {
    supportsThinking: validated.supportsThinking === true,
    capabilities: { inputModalities: ["text"] },
    ...(validated.reasoningBudget
      ? { generation: { ...generation, reasoningBudget: validated.reasoningBudget } }
      : {}),
  };
}
