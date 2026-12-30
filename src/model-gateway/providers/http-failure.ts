import type { ProviderFailure, ProviderName } from "../protocol/provider-failure-message.js";
import { isPlainObject } from "../structured-output/format-contract.js";

type HttpFailure = Extract<ProviderFailure, { code: "provider_http" }>;

/** Only provider-specific, structured rejections can refine the HTTP status.
 * Never deserialize a display message, provider identity or header from upstream.
 */
export function providerHttpFailure(provider: ProviderName, status: number, body = ""): ProviderFailure {
  if (status < 400 || status > 599) return { provider, code: "invalid_provider_response" };
  const reason = rejectionReason(provider, status, body);
  return { code: "provider_http", provider, status, ...(reason ? { reason } : {}) };
}

function rejectionReason(provider: ProviderName, status: number, body: string): HttpFailure["reason"] {
  if (!body || body.length > 16_384 || ![400, 401, 402, 404, 429].includes(status)) return undefined;
  let value: unknown;
  try { value = JSON.parse(body); } catch { return undefined; }
  if (!isPlainObject(value) || !isPlainObject(value.error)) return undefined;
  const { code, type, message } = value.error;
  if (provider === "anthropic") {
    if (status === 429 && type === "rate_limit_error") return "rate_limit";
    if (status === 401 && type === "authentication_error" && message === "invalid x-api-key")
      return "invalid_x_api_key";
    if (status === 400 && type === "invalid_request_error" && typeof message === "string"
      && message.startsWith("Your credit balance is too low to access the Anthropic API")) return "quota";
    if ((status === 400 || status === 402) && type === "billing_error") return "quota";
    return undefined;
  }
  if (provider !== "openai" && provider !== "openai-chatgpt" && provider !== "llamacpp") return undefined;
  if (provider === "openai" && status === 401 && code === "invalid_api_key") return "invalid_api_key";
  if (status === 404 && code === "model_not_found") return "model_not_found";
  if (status === 400 && code === "context_length_exceeded") return "context_length";
  if (status === 429 && (code === "insufficient_quota" || type === "insufficient_quota" || code === "usage_limit_reached"))
    return "quota";
  if (status === 429 && code === "rate_limit_exceeded") return "rate_limit";
  return undefined;
}
