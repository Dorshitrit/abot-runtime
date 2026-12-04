import type { ModelProviderAdapter } from "../contracts.js";
import { getProviderParameterCapabilities } from "../parameter-capabilities.js";
import { observeParameterOmissions } from "../parameter-issues.js";
import { emitAnthropicFormatDiagnostics } from "./diagnostics.js";
import { countAnthropicInputTokens } from "./input-token-count.js";
import { invokeAnthropicMessages } from "./invocation.js";
import { resolveAnthropicInvocationReadiness } from "./invocation-readiness.js";
import { applyAnthropicComputedOutputBudget } from "./output-budget.js";
import { buildAnthropicMessagesPayload } from "./payload.js";
import { isStrictToolRefusal, resendWithoutStrictTool } from "./strict-tool-fallback.js";
import { createAnthropicStrictToolRefusals } from "./strict-tool-refusals.js";

/** Anthropic Messages API over the gateway's shared fetch, trace and privacy pipeline. */
export function createAnthropicProviderAdapter(): ModelProviderAdapter {
  const strictToolRefusals = createAnthropicStrictToolRefusals();
  return Object.freeze({
    type: "anthropic",
    parameterCapabilities: getProviderParameterCapabilities("anthropic"),
    supportsImageInput: true,
    countInputTokens: (params) => countAnthropicInputTokens(params, strictToolRefusals),
    async invoke(params) {
      const readiness = resolveAnthropicInvocationReadiness(params.invocation);
      if (readiness.kind === "error") return readiness;
      const { baseUrl, apiKey } = readiness.settings;
      const send = (body: Record<string, unknown>) =>
        invokeAnthropicMessages(params, { url: `${baseUrl}/messages`, apiKey, payload: body });
      const payload = buildAnthropicMessagesPayload(params, {
        strictToolRefusals,
        onFormatProjection: (projection) => emitAnthropicFormatDiagnostics(params, projection),
      });
      applyAnthropicComputedOutputBudget(params, payload);
      observeParameterOmissions({ ...params, operation: params.endpoint });
      const result = await send(payload);
      if (!isStrictToolRefusal(result, payload)) return result;
      return resendWithoutStrictTool(params, { payload, result }, send, strictToolRefusals);
    },
  });
}
