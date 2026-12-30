import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { ModelGatewayEvent } from "../../types.js";
import { ModelGatewayOutputLimitError } from "../../client/invocation-error.js";
import { applyStreamLine } from "../../client/stream-parser.js";
import { createProviderEnvelopeFingerprint, estimateProviderEnvelopeInputTokens } from "../envelope-budget.js";
import { getProviderParameterCapabilities } from "../parameter-capabilities.js";
import { createBuiltInModelProviderAdapterRegistry } from "../registry.js";
import {
  ANTHROPIC_TEST_KEY_ENV, anthropicParams, anthropicRequest, messageDelta, messageStart, messageStop, sse, textBlock, toolUseBlock,
} from "./__tests__/anthropic-fixture.js";
import { createChatHandler, createInputTokenCountHandler, type GatewayResponse } from "../../server.js";
import { createInputTokenMeasurementStore } from "../../server/input-token-measurements.js";
import { createAnthropicProviderAdapter } from "./adapter.js";

const adapter = createAnthropicProviderAdapter();

function completedStream(): Response {
  return new Response(sse([messageStart, ...textBlock(0, "Hi"), messageDelta("end_turn"), messageStop]), { status: 200 });
}

function sentRequest(fetchImpl: ReturnType<typeof vi.fn>): { url: string; headers: Record<string, string>; body: Record<string, unknown> } {
  const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
  return { url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) as Record<string, unknown> };
}

describe("anthropic provider adapter", () => {
  beforeEach(() => { process.env[ANTHROPIC_TEST_KEY_ENV] = "fixture-key"; });
  afterEach(() => { delete process.env[ANTHROPIC_TEST_KEY_ENV]; });

  test("is a built-in adapter with image input, token counting and declared parameters", () => {
    const resolved = createBuiltInModelProviderAdapterRegistry({ ollamaUrl: "http://127.0.0.1:11434" }).resolve("anthropic");
    expect(resolved).toMatchObject({ type: "anthropic", supportsImageInput: true });
    expect(resolved.countInputTokens).toBeTypeOf("function");
    expect(resolved.embed).toBeUndefined();
    expect(Object.keys(getProviderParameterCapabilities("anthropic").parameters).sort()).toEqual(["max_output_tokens", "reasoning_effort"]);
  });

  test("streams a chat response through the pinned Messages API request", async () => {
    const fetchImpl = vi.fn(async () => completedStream());
    const result = await adapter.invoke(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch));
    if (result.kind !== "chat") throw new Error(`unexpected result: ${result.kind}`);
    const events: ModelGatewayEvent[] = [];
    await result.stream({ emit: (event) => events.push(event) });
    expect(events).toEqual([
      { type: "content", text: "Hi" },
      { type: "done", done: true, doneReason: null, usage: { inputTokens: 24, outputTokens: 5, totalTokens: 29, cachedInputTokens: 0, cacheWriteInputTokens: 0, reasoningTokens: 0 } },
    ]);
    const request = sentRequest(fetchImpl);
    expect(request.url).toBe("https://anthropic.test/v1/messages");
    expect(request.headers).toEqual({ "Content-Type": "application/json", "x-api-key": "fixture-key", "anthropic-version": "2026-10-21" });
    expect(request.body).toMatchObject({ model: "claude-opus-5-5", stream: true, messages: [{ role: "user", content: [{ type: "text", text: "Hello." }] }] });
  });

  test.each([
    { modelStep: "execution.file_payload.raw", reason: "model_context_window_exceeded", stop: true, typed: true },
    { modelStep: "execution.decision", reason: "model_context_window_exceeded", stop: true, typed: true },
    { modelStep: "supervisor.response", reason: "model_context_window_exceeded", stop: true, typed: true },
    { modelStep: undefined, reason: "model_context_window_exceeded", stop: true, typed: false },
    { modelStep: "execution.decision", reason: "model_context_window_exceeded", stop: false, typed: false },
    { modelStep: "execution.file_payload.raw", reason: "model_context_window_exceeded", stop: false, typed: false },
    { modelStep: "execution.file_payload.raw", reason: "pause_turn", stop: true, typed: false },
  ] as const)("classifies $reason for $modelStep only with a terminal message (stop=$stop)", async ({ modelStep, reason, stop, typed }) => {
    const body = [messageStart, ...textBlock(0, "partial"), messageDelta(reason), ...(stop ? [messageStop] : [])];
    const result = await adapter.invoke(anthropicParams(anthropicRequest({ modelStep }), async () => new Response(sse(body))));
    if (result.kind !== "chat") throw new Error("expected chat stream");
    const events: ModelGatewayEvent[] = [];
    await result.stream({ emit: (event) => events.push(event) });
    expect(events.some((event) => event.type === "done")).toBe(false);
    const terminal = events.at(-1);
    expect(terminal).toMatchObject({ type: "error" });
    const accept = () => applyStreamLine(JSON.stringify(terminal), {}, "partial");
    if (typed) {
      expect(terminal).toMatchObject({ providerCompletionReason: reason });
      expect(accept).toThrow(ModelGatewayOutputLimitError);
    } else {
      expect(terminal).not.toHaveProperty("providerCompletionReason");
      expect(accept).toThrow();
      expect(accept).not.toThrow(ModelGatewayOutputLimitError);
    }
  });

  test.each(['{"command":', '{"command":"untrusted"}'])("a terminal window cutoff withholds tool input %s from Controls", async input => {
    const request = anthropicRequest({ modelStep: "capability.controls", format: {
      type: "json_schema", name: "controls", schema: { type: "object", properties: { command: { type: "string" } } },
    } });
    const body = [messageStart, ...toolUseBlock(0, "controls", input),
      messageDelta("model_context_window_exceeded"), messageStop];
    const result = await adapter.invoke(anthropicParams(request, async () => new Response(sse(body))));
    if (result.kind !== "chat") throw new Error("expected chat stream");
    const events: ModelGatewayEvent[] = [];
    await result.stream({ emit: event => events.push(event) });
    expect(events).toEqual([{
      type: "error", error: "anthropic response incomplete: model_context_window_exceeded",
      providerCompletionReason: "model_context_window_exceeded",
    }]);
    expect(() => applyStreamLine(JSON.stringify(events[0]), {}, "")).toThrow(ModelGatewayOutputLimitError);
  });

  test("a context-window cutoff still rejects raw collection", async () => {
    const body = [messageStart, ...textBlock(0, "partial"), messageDelta("model_context_window_exceeded"), messageStop];
    const request = anthropicRequest({ modelStep: "execution.file_payload.raw" });
    await expect(adapter.invoke(anthropicParams(request, async () => new Response(sse(body)), "raw")))
      .rejects.toThrow("anthropic_stream_error: anthropic response incomplete: model_context_window_exceeded");
  });

  test.each(["execution.file_payload.raw", "capability.controls"])("an upstream error containing the cutoff name stays untyped for %s", async modelStep => {
    const body = [messageStart, { type: "error", error: { message: "model_context_window_exceeded" } }];
    const result = await adapter.invoke(anthropicParams(anthropicRequest({ modelStep }),
      async () => new Response(sse(body))));
    if (result.kind !== "chat") throw new Error("expected chat stream");
    const events: ModelGatewayEvent[] = [];
    await result.stream({ emit: (event) => events.push(event) });
    expect(events).toEqual([{ type: "error", error: "model_context_window_exceeded" }]);
  });

  test("always sends max_tokens, bounded by the model ceiling and the remaining context", async () => {
    const fetchImpl = vi.fn(async () => completedStream());
    await adapter.invoke(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch, "raw"));
    expect(sentRequest(fetchImpl).body.max_tokens).toBe(128_000);

    const small = anthropicRequest();
    small.modelPolicy!.profiles!.claude!.contextWindowTokens = 5_000;
    small.modelPolicy!.outputSafetyReserveTokens = 1_000;
    const smallFetch = vi.fn(async () => completedStream());
    await adapter.invoke(anthropicParams(small, smallFetch as unknown as typeof fetch, "raw"));
    const allowance = sentRequest(smallFetch).body.max_tokens as number;
    expect(allowance).toBeGreaterThan(3_000);
    expect(allowance).toBeLessThan(4_000);
  });

  test("keeps the computed max_tokens within a matched parameter profile's bounds", async () => {
    const profileFor = (constraint: { min?: number; max?: number }) => ({
      schemaVersion: 1 as const, revision: "test", diagnostics: [],
      profiles: [{ schemaVersion: 1 as const, id: "claude-cap",
        match: [{ provider: "anthropic", kind: "exact" as const, pattern: "claude-opus-5-5" }],
        constraints: { max_output_tokens: constraint } }],
    });
    const capped = anthropicRequest();
    capped.modelPolicy!.parameterProfiles = profileFor({ max: 4_096 });
    const fetchImpl = vi.fn(async () => completedStream());
    await adapter.invoke(anthropicParams(capped, fetchImpl as unknown as typeof fetch, "raw"));
    expect(sentRequest(fetchImpl).body.max_tokens).toBe(4_096);

    const floored = anthropicRequest();
    floored.modelPolicy!.parameterProfiles = profileFor({ min: 8_000 });
    floored.modelPolicy!.profiles!.claude!.contextWindowTokens = 5_000;
    const unusedFetch = vi.fn();
    await expect(adapter.invoke(anthropicParams(floored, unusedFetch as unknown as typeof fetch, "raw")))
      .rejects.toThrow("model_context_window_exceeded");
    expect(unusedFetch).not.toHaveBeenCalled();
  });

  test("returns a raw response body with usage", async () => {
    const fetchImpl = vi.fn(async () => completedStream());
    const result = await adapter.invoke(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch, "raw"));
    expect(result).toMatchObject({ kind: "raw", body: { text: "Hi", thinking: "", usage: { inputTokens: 24, outputTokens: 5 } } });
  });

  test("fails locally, without a request, for an unverified model or a missing key", async () => {
    const fetchImpl = vi.fn();
    const unsupported = await adapter.invoke(anthropicParams(anthropicRequest({}, "claude-sonnet-5"), fetchImpl as unknown as typeof fetch));
    expect(unsupported).toMatchObject({ kind: "error", statusCode: 400 });
    expect(unsupported.kind === "error" && unsupported.message).toContain("anthropic_model_unsupported: claude-sonnet-5");
    delete process.env[ANTHROPIC_TEST_KEY_ENV];
    await expect(adapter.invoke(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch)))
      .resolves.toEqual({
        kind: "error", statusCode: 500, message: `missing Anthropic API key env: ${ANTHROPIC_TEST_KEY_ENV}`,
        presentation: { provider: "anthropic", code: "missing_api_key" },
      });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  test.each([401, 429, 529])("reports provider HTTP %i as an error without retrying", async (status) => {
    const body = JSON.stringify({ type: "error", error: { type: "api_error", message: "rejected" } });
    const fetchImpl = vi.fn(async () => new Response(body, { status, headers: { "retry-after": "1" } }));
    const result = await adapter.invoke(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch));
    expect(result).toEqual({
      kind: "error", statusCode: status, message: body,
      presentation: { provider: "anthropic", code: "provider_http", status },
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("counts the same envelope it later sends, so the measurement binds to the request", async () => {
    const requestBody = anthropicRequest({ messages: [{ role: "system", content: "Role." }, { role: "user", content: "Hi" }] });
    const countFetch = vi.fn<typeof fetch>(async () => Response.json({ input_tokens: 1234 }));
    const invokeFetch = vi.fn<typeof fetch>(async () => completedStream());
    const params = { ...anthropicParams(requestBody, invokeFetch, "raw"), fetchInputTokenCount: countFetch };
    const counted = await adapter.countInputTokens!(params);
    expect(invokeFetch).not.toHaveBeenCalled();
    const countRequest = sentRequest(countFetch);
    expect(countRequest.url).toBe("https://anthropic.test/v1/messages/count_tokens");
    expect(countRequest.body).not.toHaveProperty("max_tokens");
    expect(countRequest.body).not.toHaveProperty("stream");
    if (counted.kind !== "counted") throw new Error("expected a count");
    expect(counted.inputTokens).toBe(1234);

    await adapter.invoke({ ...params,
      inputTokenMeasurement: { inputTokens: 1234, providerEnvelopeFingerprint: counted.providerEnvelopeFingerprint, source: "provider_input_token_count" } });
    expect(countFetch).toHaveBeenCalledOnce();
    expect(invokeFetch).toHaveBeenCalledOnce();
    const sent = sentRequest(invokeFetch).body;
    expect(createProviderEnvelopeFingerprint(sent)).toBe(counted.providerEnvelopeFingerprint);
    expect(sent.max_tokens).toBe(128_000);
  });

  test("reports an invalid count response instead of guessing", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ tokens: 3 }));
    await expect(adapter.countInputTokens!(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch)))
      .resolves.toEqual({
        kind: "error", statusCode: 502, message: "anthropic input token count response invalid",
        presentation: { provider: "anthropic", code: "invalid_provider_response" },
      });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe("provider envelope accounting", () => {
  test("includes the top-level system prompt and output schema in the estimate and the fingerprint", () => {
    const messages = [{ role: "user", content: "Hi" }];
    const withSystem = { messages, system: [{ type: "text", text: "A long system prompt. ".repeat(50) }] };
    expect(estimateProviderEnvelopeInputTokens(withSystem)).toBeGreaterThan(estimateProviderEnvelopeInputTokens({ messages }) + 100);
    expect(createProviderEnvelopeFingerprint(withSystem)).not.toBe(createProviderEnvelopeFingerprint({ messages }));
    expect(createProviderEnvelopeFingerprint({ messages, output_config: { format: { type: "json_schema", schema: {} } } }))
      .not.toBe(createProviderEnvelopeFingerprint({ messages }));
  });

  test("leaves envelopes of the existing providers unchanged", () => {
    // Hashes of the token-bearing projection as it was before the Anthropic fields were added.
    const openAI = { model: "m", input: [{ role: "user", content: "Hi" }], stream: true, max_output_tokens: 10 };
    const llamaCpp = { model: "m", messages: [{ role: "user", content: "Hi" }], stream: true, response_format: { type: "json_object" } };
    expect(createProviderEnvelopeFingerprint(openAI)).toBe("sha256:21447e0427aa31e1748f5e9c849c8a54ca8516c2e952f4d7f62095e500751118");
    expect(createProviderEnvelopeFingerprint(llamaCpp)).toBe("sha256:81001298ce1652a4ee7f990da34353a63b8173d23fa7d42479ddd5838647335d");
  });
});

function gatewayResponse(): GatewayResponse & { body: string } {
  return {
    body: "",
    setHeader: vi.fn(),
    write(chunk) { this.body += chunk; },
    end(chunk = "") { this.body += chunk; },
  };
}

describe("anthropic through the gateway handlers", () => {
  beforeEach(() => { process.env[ANTHROPIC_TEST_KEY_ENV] = "fixture-key"; });
  afterEach(() => { delete process.env[ANTHROPIC_TEST_KEY_ENV]; });

  test("a config-file anthropic profile is routed, guarded and streamed by the unchanged core", async () => {
    const { modelPolicy, ...request } = anthropicRequest({ messages: [{ role: "system", content: "Role." }, { role: "user", content: "Hi" }] });
    const fetchImpl = vi.fn(async (input: unknown) =>
      String(input).endsWith("/count_tokens") ? Response.json({ input_tokens: 42 }) : completedStream());
    const options = { modelPolicy, fetchImpl: fetchImpl as unknown as typeof fetch };

    const counted = gatewayResponse();
    await createInputTokenCountHandler(options)(request, counted);
    expect(JSON.parse(counted.body)).toMatchObject({ inputTokens: 42, provider: "anthropic", model: "claude-opus-5-5" });

    const chat = gatewayResponse();
    await createChatHandler(options)(request, chat);
    expect(chat.body).toContain('"text":"Hi"');
    expect(chat.body).toContain('"done":true');
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      "https://anthropic.test/v1/messages/count_tokens", "https://anthropic.test/v1/messages",
    ]);
  });

  test("a repair attempt uses the provider count taken for that same attempt, not an estimate", async () => {
    const base = anthropicRequest({ messages: [{ role: "user", content: "Hi" }], structuredOutputRepair: "json_schema_violation" });
    base.modelPolicy!.profiles!.claude!.contextWindowTokens = 5_000;
    const { modelPolicy, ...repairAttempt } = base;
    const { structuredOutputRepair: _marker, ...countWithoutMarker } = repairAttempt;

    async function sentMaxTokens(countRequest: Record<string, unknown>): Promise<unknown> {
      const fetchImpl = vi.fn(async (input: unknown) =>
        String(input).endsWith("/count_tokens") ? Response.json({ input_tokens: 42 }) : completedStream());
      const options = { modelPolicy, fetchImpl: fetchImpl as unknown as typeof fetch };
      const measurements = createInputTokenMeasurementStore();
      await createInputTokenCountHandler(options, measurements)(countRequest, gatewayResponse());
      await createChatHandler(options, measurements)(repairAttempt, gatewayResponse());
      const [, init] = fetchImpl.mock.calls.at(-1) as unknown as [string, RequestInit];
      return (JSON.parse(init.body as string) as Record<string, unknown>).max_tokens;
    }

    // Bound: the whole window minus the 42 counted tokens.
    expect(await sentMaxTokens(repairAttempt)).toBe(4_958);
    // A count without the attempt's marker is a different request and must not bind.
    expect(await sentMaxTokens(countWithoutMarker)).not.toBe(4_958);
  });
});
