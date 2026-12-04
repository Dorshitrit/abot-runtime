import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { isProviderStreamDisconnectionError, PROVIDER_STREAM_DISCONNECTION } from "../../protocol/provider-stream-disconnection.js";
import type { ModelGatewayEvent } from "../../types.js";
import {
  ANTHROPIC_TEST_KEY_ENV, anthropicParams, anthropicRequest, frame, messageDelta, messageStart, messageStop, textBlock,
} from "./__tests__/anthropic-fixture.js";
import { createAnthropicProviderAdapter } from "./adapter.js";
import { AnthropicResponseDisconnectionEvidence } from "./response-disconnection.js";
import { bindAnthropicResponseLifetime } from "./response-lifetime.js";
import { forwardAnthropicMessagesStream } from "./stream.js";

const encoder = new TextEncoder();

/** An upstream body that delivers the given events and then ends or fails. */
function upstream(events: readonly unknown[], failure?: Error): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode(events.map(frame).join("")));
        return;
      }
      if (failure) { controller.error(failure); return; }
      controller.close();
    },
  });
}

function socketReset(): Error {
  return Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
}

async function forwardBound(body: ReadableStream<Uint8Array>, signal?: AbortSignal): Promise<ModelGatewayEvent[]> {
  const disconnectionEvidence = new AnthropicResponseDisconnectionEvidence(signal);
  const bound = bindAnthropicResponseLifetime(new Response(body), { disconnectionEvidence });
  const events: ModelGatewayEvent[] = [];
  await forwardAnthropicMessagesStream(bound.body!, { emit: (event) => events.push(event) }, { disconnectionEvidence });
  return events;
}

describe("anthropic stream disconnection evidence", () => {
  test("types a transport end after the response started and before it completed", async () => {
    const failure = await forwardBound(upstream([messageStart, ...textBlock(0, "partial")])).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe("anthropic response not completed");
    expect(isProviderStreamDisconnectionError(failure)).toBe(true);
  });

  test("types a socket reset while reading a started response", async () => {
    const failure = await forwardBound(upstream([messageStart, ...textBlock(0, "partial")], socketReset())).catch((error: unknown) => error);
    expect(isProviderStreamDisconnectionError(failure)).toBe(true);
  });

  test("leaves a completed response and a provider error event untyped", async () => {
    const completed = await forwardBound(upstream([messageStart, ...textBlock(0, "ok"), messageDelta("end_turn"), messageStop]));
    expect(completed.at(-1)).toMatchObject({ type: "done" });
    const overloaded = await forwardBound(upstream([messageStart, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]));
    expect(overloaded).toEqual([{ type: "error", error: "overloaded_error: Overloaded" }]);
  });

  test("never types a stream that ended before the provider started a response", async () => {
    const events = await forwardBound(upstream([]));
    expect(events).toEqual([{ type: "error", error: "anthropic response not completed" }]);
  });

  test("never types an end the caller itself requested", async () => {
    const controller = new AbortController();
    controller.abort();
    const events = await forwardBound(upstream([messageStart]), controller.signal);
    expect(events).toEqual([{ type: "error", error: "anthropic response not completed" }]);
  });

  test("does not treat an unrelated read failure as a disconnection", async () => {
    const failure = await forwardBound(upstream([messageStart], new Error("decode failed"))).catch((error: unknown) => error);
    expect((failure as Error).message).toBe("decode failed");
    expect(isProviderStreamDisconnectionError(failure)).toBe(false);
  });
});

describe("anthropic adapter on a lost stream", () => {
  beforeEach(() => { process.env[ANTHROPIC_TEST_KEY_ENV] = "fixture-key"; });
  afterEach(() => { delete process.env[ANTHROPIC_TEST_KEY_ENV]; });

  test("emits the typed disconnection so the runtime can retry the step once", async () => {
    const fetchImpl = vi.fn(async () => new Response(upstream([messageStart, ...textBlock(0, "partial")]), { status: 200 }));
    const result = await createAnthropicProviderAdapter().invoke(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch));
    if (result.kind !== "chat") throw new Error(`unexpected result: ${result.kind}`);
    const events: ModelGatewayEvent[] = [];
    await result.stream({ emit: (event) => events.push(event) });
    expect(events).toEqual([
      { type: "content", text: "partial" },
      { type: "error", error: "anthropic response not completed", providerDisconnection: PROVIDER_STREAM_DISCONNECTION },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test("throws the typed disconnection on the raw endpoint", async () => {
    const fetchImpl = vi.fn(async () => new Response(upstream([messageStart]), { status: 200 }));
    const failure = await createAnthropicProviderAdapter()
      .invoke(anthropicParams(anthropicRequest(), fetchImpl as unknown as typeof fetch, "raw"))
      .catch((error: unknown) => error);
    expect(isProviderStreamDisconnectionError(failure)).toBe(true);
  });
});
