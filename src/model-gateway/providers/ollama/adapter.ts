import { observeParameterOmissions } from "../parameter-issues.js";
import { fetchOllamaProviderResponse, resolveOllamaHttpFailurePresentation, isOllamaProviderRequestFailure } from "./request-failures.js";
import { providerHttpFailure } from "../http-failure.js";
import { getProviderParameterCapabilities } from "../parameter-capabilities.js";
import type { ResolvedModelParameters } from "../../../shared/model-parameters.js";
import {
  toolMediaSafeError,
  toolMediaSafeMessage,
} from "../../observability/tool-media-privacy.js";
import type { OllamaSchemaProjectionDiagnostic } from "../../structured-output/projection.js";
import type { ModelGatewayEvent } from "../../types.js";
import type {
  ModelProviderAdapter,
  ModelProviderInvocationParams,
} from "../contracts.js";
import {
  buildOllamaPayload,
  buildOllamaRawPayload,
  type OllamaPayloadBuildOptions,
} from "./payload.js";
import {
  emitOllamaRequestProjection,
  emitOllamaSchemaDiagnostics,
  emitOllamaTiming,
  resolveOllamaBaseUrl,
} from "./request-diagnostics.js";
import {
  createOllamaStreamDiagnostics,
  isAbortFailure,
  type StreamTerminationOutcome,
} from "./stream-diagnostics.js";
import {
  collectOllamaStream,
  forwardOllamaStream,
  type OllamaProviderTiming,
} from "./stream-normalizer.js";
import { OllamaStreamTerminationError } from "./stream-termination.js";
import { embedWithOllama } from "./embeddings.js";
import { listOllamaEmbeddingModels } from "./embedding-models.js";

function readRequestId(params: ModelProviderInvocationParams): string {
  return typeof params.requestBody.debugRequestId === "string"
    ? params.requestBody.debugRequestId
    : "";
}

function buildProviderPayload(
  params: ModelProviderInvocationParams,
  options: OllamaPayloadBuildOptions,
): Record<string, unknown> {
  if (params.endpoint === "chat") {
    return buildOllamaPayload(params.requestBody, options);
  }
  return buildOllamaRawPayload(params.requestBody, options);
}

function resolveFailureOutcome(error: unknown): StreamTerminationOutcome {
  return isAbortFailure(error) ? "aborted" : "failed";
}

export function createOllamaProviderAdapter(options: {
  fallbackUrl: string;
}): ModelProviderAdapter {
  return Object.freeze({
    type: "ollama",
    parameterCapabilities: getProviderParameterCapabilities("ollama"),
    supportsImageInput: true,
    embed: (params) => embedWithOllama(params, options.fallbackUrl),
    listEmbeddingModels: (params) =>
      listOllamaEmbeddingModels(params, options.fallbackUrl),
    async invoke(params) {
      const requestId = readRequestId(params);
      let removedConstraintCount = 0;
      let parameterResolution: ResolvedModelParameters | undefined;
      const payloadOptions: OllamaPayloadBuildOptions = {
        onParameterResolution(parameters) { parameterResolution = parameters; },
        onFormatProjection(
          diagnostics: readonly OllamaSchemaProjectionDiagnostic[],
        ) {
          removedConstraintCount = diagnostics.length;
          emitOllamaSchemaDiagnostics(requestId, diagnostics);
        },
      };
      const payload = buildProviderPayload(params, payloadOptions);
      observeParameterOmissions({ ...params, parameters: parameterResolution, operation: params.endpoint });
      emitOllamaRequestProjection({
        invocationParams: params,
        payload,
        removedConstraintCount,
        parameterResolution,
      });

      const baseUrl = resolveOllamaBaseUrl(params.invocation, options.fallbackUrl);
      const fetched = await fetchOllamaProviderResponse({
        abortSignal: params.abortSignal,
        endpoint: params.endpoint,
        requestBody: params.requestBody,
        invocation: params.invocation,
        fetchImpl: params.fetchImpl,
        url: `${baseUrl}/api/chat`,
        headers: { "Content-Type": "application/json" },
        payload,
        decodeResponse: (body) => collectOllamaStream(body),
      });
      if (isOllamaProviderRequestFailure(fetched)) return fetched;
      const { response, responseTrace } = fetched;
      if (!response.ok || !response.body) {
        const message = await response.text();
        await responseTrace;
        const presentation = resolveOllamaHttpFailurePresentation({
          status: response.status, body: message, model: params.invocation.model, endpoint: baseUrl,
        });
        return {
          kind: "error" as const,
          statusCode: response.status || 502,
          message: toolMediaSafeMessage(
            message || "ollama error",
            params.requestBody,
          ),
          presentation: presentation ?? providerHttpFailure("ollama", response.status),
        };
      }

      const streamDiagnostics = createOllamaStreamDiagnostics({
        invocationParams: params,
        payload,
      });
      const streamOptions = {
        onTerminalTiming: (timing: OllamaProviderTiming) =>
          emitOllamaTiming({ invocationParams: params, payload, timing }),
        onNormalizedEvent: (event: ModelGatewayEvent) =>
          streamDiagnostics.observe(event),
      };

      if (params.endpoint === "chat") {
        const body = response.body;
        return {
          kind: "chat" as const,
          async stream(writer) {
            let outcome: StreamTerminationOutcome = "completed";
            let failure: unknown;
            try {
              await forwardOllamaStream(body, writer, streamOptions);
            } catch (error) {
              outcome = resolveFailureOutcome(error);
              failure = toolMediaSafeError(error, params.requestBody);
              if (!(error instanceof OllamaStreamTerminationError))
                throw failure;
              writer.emit({
                type: "error",
                error: toolMediaSafeMessage(error.message, params.requestBody),
              });
            } finally {
              streamDiagnostics.terminate(outcome, failure);
              await responseTrace;
            }
          },
        };
      }

      let outcome: StreamTerminationOutcome = "completed";
      let failure: unknown;
      try {
        const collected = await collectOllamaStream(
          response.body,
          streamOptions,
        );
        return {
          kind: "raw" as const,
          body: {
            text: collected.text,
            thinking: collected.thinking,
            ...(collected.usage ? { usage: collected.usage } : {}),
            ...(collected.doneReason !== undefined
              ? { providerCompletionReason: collected.doneReason }
              : {}),
          },
        };
      } catch (error) {
        outcome = resolveFailureOutcome(error);
        failure = toolMediaSafeError(error, params.requestBody);
        throw failure;
      } finally {
        streamDiagnostics.terminate(outcome, failure);
        await responseTrace;
      }
    },
  });
}
