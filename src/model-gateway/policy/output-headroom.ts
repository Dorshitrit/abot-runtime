import { matchModelParameterProfile } from "../model-parameter-profiles/matcher.js";
import { getProviderParameterCapabilities } from "../providers/parameter-capabilities.js";
import type { ModelGatewayPolicyConfig, ResolvedModelInvocation } from "../types.js";

/** Only an exhausted, context-bound output allowance can grow when the measured input shrinks. */
export function resolveAvailableOutputGain(input: {
  invocation: ResolvedModelInvocation;
  policy?: ModelGatewayPolicyConfig;
  measuredInputTokens?: number;
  providerInputTokens?: number;
  providerOutputTokens?: number;
}): number | undefined {
  const { invocation, policy, measuredInputTokens, providerInputTokens, providerOutputTokens } = input;
  if (measuredInputTokens === undefined || measuredInputTokens !== providerInputTokens) return undefined;
  if (providerOutputTokens === undefined || providerOutputTokens <= 0) return undefined;
  // An unbound client may supply a different policy or profile at the gateway.
  if (!policy) return undefined;
  const reserve = policy.outputSafetyReserveTokens ?? 0;
  const availableOutput = invocation.profile.contextWindowTokens - measuredInputTokens - reserve;
  if (availableOutput !== providerOutputTokens) return undefined;

  const ceiling = computedOutputCeiling(invocation, policy);
  return measuredInputTokens > 0 && ceiling !== undefined && ceiling > providerOutputTokens
    ? ceiling - providerOutputTokens : undefined;
}

function computedOutputCeiling(invocation: ResolvedModelInvocation, policy: ModelGatewayPolicyConfig) {
  const capability = getProviderParameterCapabilities(invocation.profile.provider);
  const modelCeiling = capability.modelOutputTokenLimits?.[invocation.model];
  if (!capability.parameters.max_output_tokens?.computedDefault || modelCeiling === undefined) return undefined;
  const field = invocation.parameters?.fields.max_output_tokens;
  if (field?.value !== undefined || field?.control?.mode === "omit" || field?.control?.mode === "value") return undefined;
  if (field?.supported === false || field?.warnings.length) return undefined;
  const catalog = policy.parameterProfiles;
  const profile = catalog && matchModelParameterProfile(catalog, invocation.profile.provider, invocation.model).profile;
  const constraint = profile?.constraints?.max_output_tokens;
  if (constraint?.supported === false || constraint?.values || constraint?.requires) return undefined;
  if (Object.values(profile?.constraints ?? {}).some(value => value.requires?.key === "max_output_tokens")) return undefined;
  if (field?.control?.mode === "inherit" && profile?.defaults?.max_output_tokens !== undefined) return undefined;

  // The provider bounds the possible gain. The consumer owns its retry policy.
  return Math.min(Math.floor(constraint?.max ?? modelCeiling), modelCeiling);
}
