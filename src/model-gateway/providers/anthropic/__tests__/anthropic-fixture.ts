import { resolveModelInvocation } from "../../../policy/invocation-policy.js";
import type { ModelGatewayRequest } from "../../../types.js";
import type { ModelProviderInvocationParams } from "../../contracts.js";

export const ANTHROPIC_TEST_KEY_ENV = "ANTHROPIC_FIXTURE_KEY";

export function anthropicRequest(overrides: Partial<ModelGatewayRequest> = {}, model = "claude-opus-5-5"): ModelGatewayRequest {
  return {
    messages: [{ role: "user", content: "Hello." }],
    modelPolicy: {
      providers: { claude: { type: "anthropic", baseUrl: "https://anthropic.test/v1", apiKeyEnv: ANTHROPIC_TEST_KEY_ENV } },
      profiles: { claude: { provider: "claude", model, contextWindowTokens: 200_000, supportsThinking: true } },
      defaults: { profileId: "claude" },
    },
    ...overrides,
  };
}

export function anthropicParams(
  requestBody: ModelGatewayRequest,
  fetchImpl: typeof fetch,
  endpoint: "chat" | "raw" = "chat",
): ModelProviderInvocationParams {
  return { endpoint, requestBody, invocation: resolveModelInvocation(requestBody), fetchImpl };
}

export const frame = (event: unknown): string => `data: ${JSON.stringify(event)}\n\n`;

export function sse(events: readonly unknown[]): ReadableStream<Uint8Array> {
  return new Response(events.map(frame).join("")).body!;
}

const usage = { input_tokens: 24, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 };

/** Event shapes recorded from the live Messages API (2026-10-21). */
export const messageStart = { type: "message_start", message: { id: "msg_1", role: "assistant", content: [], stop_reason: null, usage } };
export const ping = { type: "ping" };
export const messageStop = { type: "message_stop" };

export function messageDelta(stopReason: string, outputTokens = 5, thinkingTokens = 0) {
  return {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null, stop_details: null },
    usage: { ...usage, output_tokens: outputTokens, output_tokens_details: { thinking_tokens: thinkingTokens } },
  };
}

export function textBlock(index: number, ...deltas: string[]) {
  return [
    { type: "content_block_start", index, content_block: { type: "text", text: "" } },
    ...deltas.map((text) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text } })),
    { type: "content_block_stop", index },
  ];
}

export function thinkingBlock(index: number, ...deltas: string[]) {
  return [
    { type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } },
    ...deltas.map((thinking) => ({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking } })),
    { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "c2ln" } },
    { type: "content_block_stop", index },
  ];
}

export function toolUseBlock(index: number, name: string, ...partialJson: string[]) {
  return [
    { type: "content_block_start", index, content_block: { type: "tool_use", id: "toolu_1", name, input: {} } },
    ...partialJson.map((partial_json) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } })),
    { type: "content_block_stop", index },
  ];
}
