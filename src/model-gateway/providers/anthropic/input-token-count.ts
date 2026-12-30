import { toolMediaSafeError, toolMediaSafeMessage } from "../../observability/tool-media-privacy.js";
import type {
  ModelProviderInputTokenCountParams,
  ModelProviderInputTokenCountResult,
} from "../contracts.js";
import { createProviderEnvelopeFingerprint } from "../envelope-budget.js";
import { providerHttpFailure } from "../http-failure.js";
import { observeParameterOmissions } from "../parameter-issues.js";
import { resolveAnthropicInvocationReadiness } from "./invocation-readiness.js";
import { buildAnthropicInputTokenCountPayload } from "./payload.js";
import { anthropicRequestHeaders } from "./settings.js";
import type { AnthropicStrictToolRefusals } from "./strict-tool-refusals.js";

function readInputTokenCount(body: unknown): number | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined;
  const inputTokens = (body as Record<string, unknown>).input_tokens;
  const isValidCount = typeof inputTokens === "number" && Number.isSafeInteger(inputTokens) && inputTokens >= 0;
  return isValidCount ? inputTokens : undefined;
}

/** Counts the identical Messages envelope through the provider's non-generating endpoint. */
export async function countAnthropicInputTokens(
  params: ModelProviderInputTokenCountParams,
  strictToolRefusals?: AnthropicStrictToolRefusals,
): Promise<ModelProviderInputTokenCountResult> {
  const readiness = resolveAnthropicInvocationReadiness(params.invocation);
  if (readiness.kind === "error") return readiness;
  const payload = buildAnthropicInputTokenCountPayload(params, strictToolRefusals);
  observeParameterOmissions({ ...params, operation: "input_tokens" });
  const fetchCount = params.fetchInputTokenCount ?? params.fetchImpl;
  const response = await fetchCount(`${readiness.settings.baseUrl}/messages/count_tokens`, {
    method: "POST",
    headers: anthropicRequestHeaders(readiness.settings.apiKey),
    body: JSON.stringify(payload),
    signal: params.abortSignal,
  }).catch((error: unknown) => { throw toolMediaSafeError(error, params.requestBody); });
  if (!response.ok) {
    const message = await response.text().catch(() => "");
    return {
      kind: "error",
      statusCode: response.status || 502,
      presentation: providerHttpFailure("anthropic", response.status, message),
      message: toolMediaSafeMessage(message || "anthropic input token count error", params.requestBody),
    };
  }
  const inputTokens = readInputTokenCount(await response.json().catch(() => undefined));
  if (inputTokens === undefined) {
    return {
      kind: "error", statusCode: 502, message: "anthropic input token count response invalid",
      presentation: { provider: "anthropic", code: "invalid_provider_response" },
    };
  }
  return {
    kind: "counted",
    inputTokens,
    providerEnvelopeFingerprint: createProviderEnvelopeFingerprint(payload),
  };
}
