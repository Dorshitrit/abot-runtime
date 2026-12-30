import { GatewayModelIssues } from "./model-issues.js";
import { InputTokenCountDiagnostics } from "../observability/input-token-count-diagnostics.js";
import { traceDebug } from "../../runtime/observability/debug-logger.js";
import { resolveModelInvocation } from "../policy/invocation-policy.js";
import type { ModelGatewayRequest } from "../types.js";
import type {
  GatewayResponse,
  ModelGatewayHandlerOptions,
  ModelGatewayInvocationContext,
} from "./contracts.js";
import { respondToGatewayHandlerError } from "./errors.js";
import { onProviderInvocationFailure, sendProviderError } from "./provider-error-response.js";
import { sendJson, sendText } from "./http-response.js";
import type { InputTokenMeasurementStore } from "./input-token-measurements.js";
import {
  applyConfiguredModelPolicy,
  validateImageInvocationSupport,
  validateMessageInteractionRequest,
} from "./invocation-validation.js";
import { createAbortBoundProviderFetch } from "./provider-fetch.js";
import { createInputTokenCountRetry } from "./input-token-count-retry.js";
import { resolveProviderAdapters } from "./provider-registry.js";

export function createInputTokenCountHandler(
  options: ModelGatewayHandlerOptions = {},
  inputTokenMeasurements?: InputTokenMeasurementStore,
) {
  const { fetchImpl = fetch, modelPolicy } = options;
  const providerAdapters = resolveProviderAdapters(options);

  return async function inputTokenCountHandler(
    requestBody: ModelGatewayRequest,
    response: GatewayResponse,
    context: ModelGatewayInvocationContext = {},
  ): Promise<void> {
    const abortSignal = context.abortSignal ?? new AbortController().signal;
    const issues = new GatewayModelIssues();
    const diagnostics = new InputTokenCountDiagnostics("model-gateway.server", requestBody);
    try {
      abortSignal.throwIfAborted();
      const effectiveRequestBody = applyConfiguredModelPolicy(
        requestBody,
        modelPolicy,
      );
      const messageValidationError = validateMessageInteractionRequest({
        requestBody: effectiveRequestBody,
        endpoint: "chat",
      });
      if (messageValidationError) {
        return sendText(response, 400, messageValidationError);
      }

      diagnostics.setPhase("resolve");
      const invocation = resolveModelInvocation(effectiveRequestBody);
      diagnostics.bindInvocation(invocation);
      const providerAdapter = providerAdapters.resolve(
        invocation.profile.provider,
      );
      const imageValidationError = validateImageInvocationSupport({
        requestBody: effectiveRequestBody,
        invocation,
        providerAdapter,
        endpoint: "chat",
      });
      if (imageValidationError) {
        return sendText(response, 400, imageValidationError);
      }
      if (!providerAdapter.countInputTokens) {
        return sendText(
          response,
          501,
          "model_provider_input_token_count_unsupported",
        );
      }

      diagnostics.setPhase("provider_count");
      const observedFetch = diagnostics.observeFetch(fetchImpl);
      const boundFetch = (transport: typeof fetch) => createAbortBoundProviderFetch({
        endpoint: "input_tokens",
        requestBody: effectiveRequestBody,
        invocation,
        abortSignal,
        fetchImpl: transport,
      });
      const countFetch = createInputTokenCountRetry(observedFetch, outcome => diagnostics.transportRetry(outcome));
      const result = await providerAdapter.countInputTokens({
        onIssue: issues.observe,
        endpoint: "chat",
        abortSignal,
        requestBody: effectiveRequestBody,
        invocation,
        fetchImpl: boundFetch(observedFetch),
        fetchInputTokenCount: boundFetch(countFetch),
      }).catch(onProviderInvocationFailure(response, effectiveRequestBody, providerAdapter.type, abortSignal));
      if (abortSignal.aborted) {
        return;
      }
      if (result.kind === "error") {
        issues.writeHeader(response);
        diagnostics.failed({ kind: "provider_result", statusCode: result.statusCode, aborted: false });
        return sendProviderError(response, result, effectiveRequestBody);
      }

      diagnostics.setPhase("measurement_record");
      inputTokenMeasurements?.record(
        { requestBody: effectiveRequestBody, invocation },
        result,
      );

      traceDebug("model-gateway.server", "model.input_tokens.counted", {
        requestId:
          typeof effectiveRequestBody.debugRequestId === "string"
            ? effectiveRequestBody.debugRequestId
            : "",
        modelStep: effectiveRequestBody.modelStep,
        profileId: invocation.profile.id,
        provider: invocation.profile.provider,
        model: invocation.model,
        inputTokens: result.inputTokens,
      });
      diagnostics.setPhase("response_write");
      issues.writeHeader(response);
      return sendJson(response, 200, {
        inputTokens: result.inputTokens,
        profileId: invocation.profile.id,
        provider: invocation.profile.provider,
        model: invocation.model,
        contextWindowTokens: invocation.profile.contextWindowTokens,
        source: "provider_input_token_count",
      });
    } catch (error) {
      issues.writeHeader(response);
      diagnostics.failed({ kind: "exception", error, aborted: abortSignal.aborted });
      respondToGatewayHandlerError({
        error,
        response,
        abortSignal,
        includeContextWindowErrors: false,
      });
    }
  };
}
