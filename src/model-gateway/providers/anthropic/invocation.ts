import { providerHttpFailure } from "../http-failure.js";
import { fetchProviderWithTrace } from "../../model-io-trace.js";
import { toolMediaSafeError, toolMediaSafeEvent, toolMediaSafeMessage } from "../../observability/tool-media-privacy.js";
import type { ModelProviderInvocationParams, ModelProviderInvocationResult } from "../contracts.js";
import { emitAnthropicStreamTermination, emitAnthropicToolOutputDeviation } from "./diagnostics.js";
import { resolveAnthropicToolOutputName } from "./payload.js";
import { bindAnthropicResponseLifetime } from "./response-lifetime.js";
import { anthropicRequestHeaders } from "./settings.js";
import { collectAnthropicMessagesStream, forwardAnthropicMessagesStream } from "./stream.js";
import { AnthropicResponseDisconnectionEvidence } from "./response-disconnection.js";
import type { AnthropicToolOutputDeviation } from "./tool-output-collector.js";
import { isProviderStreamDisconnectionError, PROVIDER_STREAM_DISCONNECTION } from "../../protocol/provider-stream-disconnection.js";

/**
 * Sends one prepared Messages request and reports a failed call as it is: no
 * retry, no other model, no output repair. The one resend this adapter makes,
 * of a request whose enforced tool schema the provider refused, is decided by
 * its caller.
 */
export async function invokeAnthropicMessages(
  params: ModelProviderInvocationParams,
  options: Readonly<{ url: string; apiKey: string; payload: Record<string, unknown> }>,
): Promise<ModelProviderInvocationResult> {
  const streamOptions = {
    toolOutputName: resolveAnthropicToolOutputName(options.payload),
    reportContextWindowCutoff: params.endpoint === "chat" && params.requestBody.modelStep !== undefined,
    disconnectionEvidence: new AnthropicResponseDisconnectionEvidence(params.abortSignal),
  };
  // The trace decodes the same response a second time, so only the result stream reports a deviation.
  const resultStreamOptions = {
    ...streamOptions,
    onToolOutputDeviation: (deviation: AnthropicToolOutputDeviation) =>
      emitAnthropicToolOutputDeviation(params, streamOptions.toolOutputName, deviation),
  };
  const { response, responseTrace } = await fetchProviderWithTrace({
    endpoint: params.endpoint,
    requestBody: params.requestBody,
    invocation: params.invocation,
    fetchImpl: async (input, init) => bindAnthropicResponseLifetime(
      await params.fetchImpl(input, { ...init, ...(params.abortSignal ? { signal: params.abortSignal } : {}) }),
      streamOptions,
    ),
    url: options.url,
    headers: anthropicRequestHeaders(options.apiKey),
    payload: options.payload,
    decodeResponse: (body) => collectAnthropicMessagesStream(body, streamOptions),
  });
  if (!response.ok || !response.body) {
    const message = await response.text();
    await responseTrace;
    return {
      kind: "error",
      statusCode: response.ok ? 502 : response.status,
      presentation: providerHttpFailure("anthropic", response.status, message),
      message: toolMediaSafeMessage(message || "anthropic error", params.requestBody),
    };
  }

  const startedAt = Date.now();
  const body = response.body;
  if (params.endpoint === "chat") {
    return {
      kind: "chat",
      async stream(writer) {
        let failure: unknown;
        try {
          await forwardAnthropicMessagesStream(body, {
            emit: (event) => writer.emit(toolMediaSafeEvent(event, params.requestBody)),
          }, resultStreamOptions);
        } catch (error) {
          failure = toolMediaSafeError(error, params.requestBody);
          if (!isProviderStreamDisconnectionError(error)) throw failure;
          // A typed disconnection lets the runtime retry the step once; everything else is final.
          writer.emit({
            type: "error",
            error: toolMediaSafeMessage(error instanceof Error ? error.message : "provider stream disconnected", params.requestBody),
            providerDisconnection: PROVIDER_STREAM_DISCONNECTION,
          });
        } finally {
          emitAnthropicStreamTermination(params, startedAt, failure);
          await responseTrace;
        }
      },
    };
  }

  let failure: unknown;
  try {
    const collected = await collectAnthropicMessagesStream(body, resultStreamOptions);
    return {
      kind: "raw",
      body: {
        text: collected.text,
        thinking: collected.thinking,
        ...(collected.usage ? { usage: collected.usage } : {}),
        ...(collected.doneReason ? { providerCompletionReason: collected.doneReason } : {}),
      },
    };
  } catch (error) {
    failure = toolMediaSafeError(error, params.requestBody);
    throw failure;
  } finally {
    emitAnthropicStreamTermination(params, startedAt, failure);
    await responseTrace;
  }
}
