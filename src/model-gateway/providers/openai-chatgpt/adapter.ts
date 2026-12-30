import { ChatGptAuthError } from "../../../provider-auth/chatgpt/contracts.js";
import { PROVIDER_CONTEXT_OVERFLOW } from "../../protocol/provider-context-overflow.js";
import { observeParameterOmissions } from "../parameter-issues.js";
import { getChatGptAuthService } from "../../../provider-auth/chatgpt/service.js";
import type { ModelProviderAdapter } from "../contracts.js";
import { getProviderParameterCapabilities } from "../parameter-capabilities.js";
import { emitOpenAISchemaDiagnostics } from "../openai/diagnostics.js";
import { invokeOpenAIResponses } from "../openai/responses-invocation.js";
import { buildChatGptResponsesPayload } from "./payload.js";
import { CHATGPT_RESPONSES_URL, resolveChatGptAccountRef } from "./settings.js";

function chatGptFailureCode(error: ChatGptAuthError) {
  if (error.statusCode === 401 || error.code === "chatgpt_account_not_found") return "chatgpt_sign_in";
  if (error.code === "chatgpt_network_error") return "provider_unreachable";
  if (error.code === "chatgpt_plan_required") return "chatgpt_plan_required";
  return "provider_configuration";
}

export function createChatGptProviderAdapter(options: Readonly<{
  getAccessToken?: (accountRef: string, signal?: AbortSignal) => Promise<string>;
}> = {}): ModelProviderAdapter {
  const getAccessToken = options.getAccessToken ?? ((accountRef, signal) =>
    getChatGptAuthService().getAccessToken(accountRef, signal));
  return Object.freeze({
    type: "openai-chatgpt",
    parameterCapabilities: getProviderParameterCapabilities("openai-chatgpt"),
    supportsImageInput: true,
    async invoke(params) {
      params.abortSignal?.throwIfAborted();
      let accessToken: string;
      try {
        const accountRef = resolveChatGptAccountRef(params.invocation);
        accessToken = await getAccessToken(accountRef, params.abortSignal);
      } catch (error) {
        params.abortSignal?.throwIfAborted();
        if (!(error instanceof ChatGptAuthError)) throw error;
        return {
          kind: "error", statusCode: error.statusCode, message: error.message,
          presentation: { provider: "openai-chatgpt", code: chatGptFailureCode(error) },
        };
      }
      params.abortSignal?.throwIfAborted();
      const requestId = typeof params.requestBody.debugRequestId === "string"
        ? params.requestBody.debugRequestId : "";
      const payload = buildChatGptResponsesPayload(params.requestBody, {
        onFormatProjection: (diagnostics) => emitOpenAISchemaDiagnostics(requestId, diagnostics, "openai-chatgpt"),
      });
      observeParameterOmissions({ ...params, operation: params.endpoint });
      return invokeOpenAIResponses({
        ...params,
        fetchImpl: (input, init) => params.fetchImpl(input, { ...init, redirect: "error" }),
      }, {
        url: CHATGPT_RESPONSES_URL, accessToken, payload, requireCompletedResponse: true,
        assembleCompletedFunctionItems: true,
        contextOverflow: PROVIDER_CONTEXT_OVERFLOW,
      });
    },
  });
}
