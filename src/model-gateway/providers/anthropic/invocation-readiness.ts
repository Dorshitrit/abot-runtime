import type { ModelProviderInvocationError } from "../contracts.js";
import type { ResolvedModelInvocation } from "../../types.js";
import { resolveAnthropicProviderSettings, type AnthropicProviderSettings } from "./settings.js";
import { SUPPORTED_ANTHROPIC_MODELS } from "./supported-models.js";


type AnthropicInvocationReadiness =
  | Readonly<{ kind: "ready"; settings: AnthropicProviderSettings & { apiKey: string } }>
  | ModelProviderInvocationError;

function isSupportedAnthropicModel(model: string): boolean {
  return SUPPORTED_ANTHROPIC_MODELS.includes(model);
}

/** Configuration faults are reported locally instead of as a provider rejection. */
export function resolveAnthropicInvocationReadiness(invocation: ResolvedModelInvocation): AnthropicInvocationReadiness {
  if (!isSupportedAnthropicModel(invocation.model)) {
    return {
      kind: "error",
      statusCode: 400,
      presentation: { provider: "anthropic", code: "unsupported_model" },
      message: `anthropic_model_unsupported: ${invocation.model}. Supported models: ${SUPPORTED_ANTHROPIC_MODELS.join(", ")}`,
    };
  }
  const settings = resolveAnthropicProviderSettings(invocation.profile.providerConfig);
  if (!settings.apiKey) {
    return {
      kind: "error", statusCode: 500, message: `missing Anthropic API key env: ${settings.apiKeyEnv}`,
      presentation: { provider: "anthropic", code: "missing_api_key" },
    };
  }
  return { kind: "ready", settings: { ...settings, apiKey: settings.apiKey } };
}
