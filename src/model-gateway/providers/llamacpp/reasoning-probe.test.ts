import { describe, expect, test, vi } from "vitest";
import { probeLlamaReasoning } from "./reasoning-probe.js";

const baseUrl = "https://inference.example/prefix/v1/";
const server = "https://inference.example/prefix";
const model = "selected";
const router = { role: "router", model_alias: "llama-server", models_autoload: true };
const props = { model_alias: model, chat_template_caps: { reasoning_effort_levels: ["low", "high"] } };
const expected = { kind: "levels", levels: ["low", "high"], canDisableThinking: false };

function metadata(...replies: unknown[]) {
  const fetchImpl = vi.fn<typeof fetch>();
  for (const reply of replies) {
    fetchImpl.mockResolvedValueOnce(reply instanceof Response ? reply : Response.json(reply));
  }
  return fetchImpl;
}

describe("llama.cpp reasoning metadata", () => {
  test("reads the selected standalone model at the server root without sending credentials by default", async () => {
    const fetchImpl = metadata({ ...props, is_sleeping: true });
    expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl })).toEqual(expected);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(`${server}/props`, {
      headers: { Accept: "application/json" }, method: "GET", redirect: "error", signal: expect.any(AbortSignal),
    });
  });

  test("verifies secondary standalone aliases against the single model catalog", async () => {
    const fetchImpl = metadata(props, { data: [{ id: model, aliases: ["secondary"] }] });
    expect(await probeLlamaReasoning({ baseUrl: server, model: "secondary", fetchImpl })).toEqual(expected);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([`${server}/props`, `${server}/models`]);
  });

  test.each(["loaded", "sleeping"])("queries only the %s router child, without letting it autoload", async (value) => {
    const alias = "vendor/a + b&autoload=true#suffix";
    const target = { id: model, aliases: [alias, "alternate"], status: { value } };
    const fetchImpl = metadata(router, { data: [{ id: "other" }, target] }, {
      ...props, model_alias: value === "loaded" ? model : "alternate",
    });
    expect(await probeLlamaReasoning({ baseUrl, model: alias, apiKey: "key-for-test", fetchImpl })).toEqual(expected);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
      `${server}/props`, `${server}/models`, `${server}/props?model=${encodeURIComponent(alias)}&autoload=false`,
    ]);
    for (const [, init] of fetchImpl.mock.calls) {
      expect(init).toMatchObject({
        method: "GET", redirect: "error", headers: { Accept: "application/json", Authorization: "Bearer key-for-test" },
      });
      expect(init?.body).toBeUndefined();
    }
  });

  test.each(["unloaded", "loading", "downloading", "failed", "unknown", undefined])(
    "skips router child with status %s even if another child is ready",
    async (value) => {
      const fetchImpl = metadata(router, { data: [
        { id: model, status: { value } }, { id: "other", status: { value: "loaded" } },
      ] });
      expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl })).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledTimes(2);
    },
  );

  test("does not select an ambiguous alias or a default model from an unrelated proxy", async () => {
    const first = { id: model, status: { value: "loaded" } };
    const second = { id: "second", aliases: [model], status: { value: "loaded" } };
    const duplicate = metadata(router, { data: [first, second] });
    expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl: duplicate })).toBeUndefined();
    expect(duplicate).toHaveBeenCalledTimes(2);
    const unrelated = metadata({ ...props, model_alias: "default" }, { data: [{ id: model }] });
    expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl: unrelated })).toBeUndefined();
  });

  test.each([
    { ...props, model_alias: "other" },
    { ...props, model_alias: null },
    { ...props, role: "router" },
    new Response(null, { status: 400 }),
  ])("rejects unverified or evicted child metadata", async (reply) => {
    const fetchImpl = metadata(router, { data: [{ id: model, status: { value: "loaded" } }] }, reply);
    expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl })).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  test("returns no capability for malformed, unsupported, redirected or unavailable endpoints", async () => {
    for (const reply of [
      null, {}, { model_alias: model }, { ...props, model_alias: undefined },
      new Response("{"), new Response(null, { status: 401 }), new Response(null, { status: 302 }),
    ]) {
      const fetchImpl = metadata(reply);
      expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl })).toBeUndefined();
      expect(fetchImpl).toHaveBeenCalledOnce();
    }
    const failed = vi.fn<typeof fetch>().mockRejectedValue(new Error("private key or URL"));
    expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl: failed })).toBeUndefined();
    const unused = vi.fn<typeof fetch>();
    expect(await probeLlamaReasoning({ baseUrl: "http://user@localhost", model, fetchImpl: unused })).toBeUndefined();
    expect(unused).not.toHaveBeenCalled();
  });

  test("bounds streamed metadata even when content length is absent", async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(props)));
        controller.enqueue(new Uint8Array(256 * 1024).fill(32));
      },
      cancel,
    });
    const fetchImpl = metadata(new Response(stream));
    expect(await probeLlamaReasoning({ baseUrl, model, fetchImpl })).toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
  });

  test("uses a single deadline even when the server stalls before sending headers", async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = metadata(router).mockReturnValueOnce(new Promise<Response>(() => {}));
      const pending = probeLlamaReasoning({ baseUrl, model, fetchImpl });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await pending).toBeUndefined();
      expect(fetchImpl.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  test("cancels an unfinished body and skips any further requests when the caller aborts", async () => {
    const controller = new AbortController();
    const cancel = vi.fn();
    const fetchImpl = metadata(new Response(new ReadableStream<Uint8Array>({ cancel })));
    const params = { baseUrl, model, fetchImpl, signal: controller.signal };
    const pending = probeLlamaReasoning(params);
    await Promise.resolve();
    controller.abort();
    expect(await pending).toBeUndefined();
    expect(cancel).toHaveBeenCalledOnce();
    expect(await probeLlamaReasoning(params)).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
