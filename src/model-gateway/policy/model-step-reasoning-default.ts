import { resolveModelInvocationStep } from "../../shared/model-step-registry.js";
import { matchModelParameterProfile } from "../model-parameter-profiles/matcher.js";
import type { ModelGatewayRequest, ModelGenerationConfig, ModelProfile } from "../types.js";
import { mergeModelGenerationConfig } from "./model-generation-merge.js";
import { invocationTemplateReasoning } from "../providers/llamacpp/reasoning-cache.js";

type ModelStepDefaultRequest = Pick<ModelGatewayRequest, "modelStep" | "modelPolicy">;

/**
 * A step's registered reasoning effort is a non-binding calibration. It replaces the model's
 * general effort for that step only, and yields to any reasoning configured for the exact step.
 * `stepGenerations` are the generation overlays selected specifically for this step.
 */
export function applyModelStepReasoningDefault(
  profile: ModelProfile,
  request: ModelStepDefaultRequest,
  stepGenerations: readonly (ModelGenerationConfig | undefined)[],
): ModelProfile {
  const effort = resolveModelInvocationStep(request.modelStep)?.defaultReasoningEffort;
  if (effort === undefined) return profile;
  if (stepGenerations.some(configuresReasoning)) return profile;
  if (omitsReasoningEffortControl(profile)) return profile;
  if (effort === "none" && cannotDisableThinking(profile, request)) return profile;
  return { ...profile, generation: mergeModelGenerationConfig(profile.generation, { reasoningEffort: effort }) };
}

/** Effort and budget are one decision: a step that sets either one has chosen its own reasoning. */
function configuresReasoning(generation: ModelGenerationConfig | undefined): boolean {
  if (!generation) return false;
  if (generation.reasoningEffort !== undefined) return true;
  if (generation.reasoningBudget !== undefined) return true;
  if (generation.reasoningBudgetByMode !== undefined) return true;
  if (generation.parameters?.reasoning_effort !== undefined) return true;
  return generation.parameters?.thinking_budget !== undefined;
}

/** An explicit omission is a transport decision for this model; a step default must not start sending the control. */
function omitsReasoningEffortControl(profile: ModelProfile): boolean {
  return profile.generation.parameters?.reasoning_effort?.mode === "omit";
}

/** Asking such a model for no reasoning would only be dropped and reported as an unsupported level. */
function cannotDisableThinking(profile: ModelProfile, request: ModelStepDefaultRequest): boolean {
  if (invocationTemplateReasoning(profile)?.canDisableThinking === false) return true;
  const catalog = request.modelPolicy?.parameterProfiles;
  if (!catalog) return false;
  const reasoning = matchModelParameterProfile(catalog, profile.provider, profile.model).profile?.reasoning;
  if (!reasoning) return false;
  return reasoning.canDisableThinking !== true;
}
