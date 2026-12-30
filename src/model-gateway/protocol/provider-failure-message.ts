const PROVIDER_NAMES = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-chatgpt": "ChatGPT",
  llamacpp: "llama.cpp",
  ollama: "Ollama",
} as const;

export type ProviderName = keyof typeof PROVIDER_NAMES;
export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === "string" && Object.hasOwn(PROVIDER_NAMES, value);
}

const STREAM_REASONS = ["authentication", "rate_limit", "quota", "unavailable", "model_not_found", "permission"] as const;
export type ProviderStreamReason = typeof STREAM_REASONS[number];

export type ProviderFailure = Readonly<{
  provider: ProviderName;
  code: "provider_stream";
  reason: ProviderStreamReason;
}> | Readonly<{
  provider: ProviderName;
  code: "provider_unreachable" | "missing_api_key" | "provider_configuration"
    | "chatgpt_sign_in" | "chatgpt_plan_required" | "unsupported_model" | "invalid_provider_response";
}> | Readonly<{
  provider: ProviderName;
  code: "provider_http";
  status: number;
  reason?: "invalid_x_api_key" | "invalid_api_key" | "quota" | "rate_limit" | "model_not_found" | "context_length";
}>;

/** Rebuild the closed set of facts. Arbitrary fields never reach the display or wire. */
export function readProviderFailure(value: Record<string, unknown>): ProviderFailure | undefined {
  const { provider, code, status, reason } = value;
  if (!isProviderName(provider)) return undefined;
  switch (code) {
    case "provider_unreachable":
    case "missing_api_key":
    case "provider_configuration":
    case "unsupported_model":
    case "invalid_provider_response":
      return { provider, code };
    case "chatgpt_plan_required":
    case "chatgpt_sign_in":
      return provider === "openai-chatgpt" ? { provider, code } : undefined;
    case "provider_stream": {
      const known = STREAM_REASONS.find((item) => item === reason);
      return known ? { provider, code, reason: known } : undefined;
    }
    case "provider_http":
      if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599) return undefined;
      if (reason === undefined) return { provider, code, status };
      if (reason === "invalid_x_api_key" && provider === "anthropic" && status === 401) return { provider, code, status, reason };
      if (reason === "invalid_api_key" && provider === "openai" && status === 401) return { provider, code, status, reason };
      if (reason === "rate_limit" && status === 429) return { provider, code, status, reason };
      if (reason === "quota" && [400, 402, 429].includes(status)) return { provider, code, status, reason };
      if (reason === "model_not_found" && status === 404) return { provider, code, status, reason };
      if (reason === "context_length" && status === 400) return { provider, code, status, reason };
      return undefined;
    default:
      return undefined;
  }
}

export function providerFailureMessage(failure: ProviderFailure): string {
  const name = PROVIDER_NAMES[failure.provider];
  switch (failure.code) {
    case "missing_api_key": return `No API key is configured for ${name}. Check the API key in Settings.`;
    case "provider_configuration": return `Check the ${name} connection settings and selected model.`;
    case "chatgpt_plan_required": return "Enable plan usage for the selected ChatGPT account in Settings.";
    case "chatgpt_sign_in": return "Sign in to ChatGPT again in Settings.";
    case "unsupported_model": return `The selected model isn't supported by the ${name} adapter. Choose another model in Settings.`;
    case "provider_unreachable": return `Can't reach ${name}. Check the service and your connection settings.`;
    case "invalid_provider_response": return `${name} returned an invalid response. Check the model and provider settings.`;
    case "provider_stream": return `${name} · ${rejectionGuidance(failure.provider, failure.reason)}`;
    case "provider_http": return `${name} · HTTP ${failure.status} ${httpGuidance(failure)}`;
  }
}

function rejectionGuidance(provider: ProviderName, reason: ProviderStreamReason): string {
  switch (reason) {
    case "authentication":
      if (provider === "ollama") return "Authentication failed. Check access to the configured Ollama service.";
      if (provider === "openai-chatgpt") return "Authentication failed. Sign in to ChatGPT again in Settings.";
      return "Authentication failed. Check the API key in Settings.";
    case "quota":
      if (provider === "openai-chatgpt") return "Usage quota reached. Check your plan limits and reset time.";
      return "Check your usage quota and billing before retrying.";
    case "model_not_found": return "Model not found. Check the model name and your access to it.";
    case "permission": return "Access denied. Check your permissions for the selected model.";
    case "rate_limit": return "Rate limit reached. Wait before retrying or check your usage limits.";
    case "unavailable": return "Service temporarily unavailable. Try again later.";
  }
}

function httpGuidance(failure: Extract<ProviderFailure, { code: "provider_http" }>): string {
  const { provider, status, reason } = failure;
  if (reason === "invalid_x_api_key") return "invalid x-api-key. Check the API key in Settings.";
  if (reason === "invalid_api_key") return "invalid_api_key. Check the API key in Settings.";
  if (reason === "model_not_found" || reason === "rate_limit") return rejectionGuidance(provider, reason);
  if (reason === "context_length") return "The request exceeds the model's context window. Shorten the input or choose a larger context window.";
  if (reason === "quota" || status === 402) return rejectionGuidance(provider, "quota");
  if (status === 401) return rejectionGuidance(provider, "authentication");
  if (status === 403) return rejectionGuidance(provider, "permission");
  if (status === 404) return "Resource not found. Check the provider address and selected model.";
  if (status === 408 || status === 504) return "The request timed out. Try again later.";
  if (status === 413) return "The request is too large. Reduce the input size and try again.";
  if (status === 429) return "Too many requests. Check your rate limit and usage quota before retrying.";
  if (status === 529 || status === 503) return rejectionGuidance(provider, "unavailable");
  if (status >= 500) return "Provider error. Try again later.";
  return "The provider rejected the request. Check the model and provider settings.";
}
