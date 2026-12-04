import { traceDebug } from "../../../runtime/observability/debug-logger.js";
import { matchModelParameterProfile } from "../../model-parameter-profiles/matcher.js";
import { ModelProviderContextWindowExceededError } from "../../observability/context-window-guard.js";
import { createProviderTraceContext } from "../../observability/provider-trace-context.js";
import type { ModelProviderInvocationParams } from "../contracts.js";
import { resolveProviderEnvelopeInputTokens } from "../envelope-budget.js";
import { getProviderParameterCapabilities } from "../parameter-capabilities.js";

const ANTHROPIC_MIN_OUTPUT_TOKENS = 1;

function hasExplicitOutputAllowance(payload: Record<string, unknown>): boolean {
  return typeof payload.max_tokens === "number";
}

function isPositiveTokenBound(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** A matched parameter profile may cap or floor the allowance below the provider ceiling. */
function resolveProfileOutputBounds({ invocation, requestBody }: ModelProviderInvocationParams): { min?: number; max?: number } {
  const catalog = requestBody.modelPolicy?.parameterProfiles;
  if (!catalog) return {};
  const matched = matchModelParameterProfile(catalog, invocation.profile.provider, invocation.model).profile;
  return matched?.constraints?.max_output_tokens ?? {};
}

/**
 * The Messages API requires `max_tokens` on every request. Unless the profile
 * set one, grant what the model ceiling and the remaining context allow.
 */
export function applyAnthropicComputedOutputBudget(
  params: ModelProviderInvocationParams,
  payload: Record<string, unknown>,
): void {
  if (hasExplicitOutputAllowance(payload)) return;
  const { invocation, requestBody } = params;
  const { profile } = invocation;
  const ceiling = getProviderParameterCapabilities(profile.provider).modelOutputTokenLimits?.[invocation.model];
  if (ceiling === undefined) throw new TypeError(`anthropic_model_output_ceiling_unknown: ${invocation.model}`);
  const assessment = resolveProviderEnvelopeInputTokens({
    payload,
    tokenEstimation: profile.context.tokenEstimation,
    measurement: params.inputTokenMeasurement,
  });
  // Old saved policies and standalone gateway clients do not carry a runner reserve.
  const reserve = requestBody.modelPolicy?.outputSafetyReserveTokens ?? 0;
  const bounds = resolveProfileOutputBounds(params);
  const ceilings = [ceiling, bounds.max].filter(isPositiveTokenBound);
  const allowance = Math.floor(Math.min(...ceilings, profile.contextWindowTokens - assessment.inputTokens - reserve));
  // Never overdraw the remaining context to reach a configured minimum.
  if (allowance < Math.max(ANTHROPIC_MIN_OUTPUT_TOKENS, bounds.min ?? 0)) throw new ModelProviderContextWindowExceededError();
  payload.max_tokens = allowance;
  traceDebug("model-gateway.server", "provider.output_budget.assessed", {
    ...createProviderTraceContext(params), outcome: "computed",
    modelOutputCeilingTokens: Math.min(...ceilings), contextWindowTokens: profile.contextWindowTokens,
    inputTokens: assessment.inputTokens, measurement: assessment.measurement,
    measurementBinding: assessment.measurementBinding, safetyReserveTokens: reserve, maxOutputTokens: allowance,
  });
}
