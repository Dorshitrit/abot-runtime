import { collectedStreamError } from "../stream-rejection.js";
import { readSseDataFrames } from "../../protocol/sse-data.js";
import type { ModelGatewayEvent, ModelTokenUsage } from "../../types.js";
import type { ModelProviderEventSink } from "../contracts.js";
import { AnthropicMessagesStreamNormalizer, type AnthropicStreamOptions } from "./stream-normalizer.js";

function parseStreamFrame(frame: string): unknown {
  // Keep gateway behavior: ignore malformed upstream stream chunks.
  try { return JSON.parse(frame); } catch { return undefined; }
}

export async function forwardAnthropicMessagesStream(
  body: ReadableStream<Uint8Array>,
  sink: ModelProviderEventSink,
  options: AnthropicStreamOptions = {},
): Promise<void> {
  const normalizer = new AnthropicMessagesStreamNormalizer(options);
  for await (const frame of readSseDataFrames(body)) {
    for (const event of normalizer.consume(parseStreamFrame(frame))) sink.emit(event);
    if (normalizer.hasTerminated) return;
  }
  options.disconnectionEvidence?.assertNotDisconnected();
  for (const event of normalizer.end()) sink.emit(event);
}

export type CollectedAnthropicResponse = {
  text: string;
  thinking: string;
  usage?: ModelTokenUsage;
  doneReason?: string;
};

export async function collectAnthropicMessagesStream(
  body: ReadableStream<Uint8Array>,
  options: AnthropicStreamOptions = {},
): Promise<CollectedAnthropicResponse> {
  const collected: CollectedAnthropicResponse = { text: "", thinking: "" };
  await forwardAnthropicMessagesStream(body, {
    emit(event: ModelGatewayEvent) {
      if (event.type === "content") { collected.text += event.text; return; }
      if (event.type === "thinking") { collected.thinking += event.text; return; }
      if (event.type === "error") throw collectedStreamError(event, new Error(`anthropic_stream_error: ${event.error}`));
      if (event.usage) collected.usage = event.usage;
      if (event.doneReason) collected.doneReason = event.doneReason;
    },
  }, options);
  return collected;
}
