import type { ModelGatewayProviderConfig } from "../../types.js";

const DEFAULT_ANTHROPIC_BASE_URL = "https://api.anthropic.com/v1";
const DEFAULT_ANTHROPIC_API_KEY_ENV = "ANTHROPIC_API_KEY";
const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Pinned on purpose: an API version changes request validation, so moving it
 * requires re-verifying the payload this adapter builds.
 */
export const ANTHROPIC_API_VERSION = "2026-10-21";

export type AnthropicProviderSettings = Readonly<{
  baseUrl: string;
  apiKeyEnv: string;
  apiKey?: string;
}>;

function resolveApiKeyEnvironment(config: ModelGatewayProviderConfig | undefined): string {
  const configuredName = config?.apiKeyEnv?.trim() || DEFAULT_ANTHROPIC_API_KEY_ENV;
  return ENV_VAR_NAME_PATTERN.test(configuredName) ? configuredName : DEFAULT_ANTHROPIC_API_KEY_ENV;
}

export function resolveAnthropicProviderSettings(
  config: ModelGatewayProviderConfig | undefined,
): AnthropicProviderSettings {
  const apiKeyEnv = resolveApiKeyEnvironment(config);
  const apiKey = process.env[apiKeyEnv]?.trim();
  return {
    baseUrl: (config?.baseUrl?.trim() || DEFAULT_ANTHROPIC_BASE_URL).replace(/\/+$/, ""),
    apiKeyEnv,
    ...(apiKey ? { apiKey } : {}),
  };
}

export function anthropicRequestHeaders(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": ANTHROPIC_API_VERSION,
  };
}
