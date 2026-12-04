import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { traceDebug } from "../../runtime/observability/debug-logger.js";
import { createModelProviderAdapterRegistry } from "../providers/contracts.js";
import type { ModelProviderAdapter } from "../providers/contracts.js";
import type { ModelGatewayRequest } from "../types.js";
import type { GatewayResponse } from "./contracts.js";
import type { InputTokenMeasurementStore } from "./input-token-measurements.js";
import { createInputTokenCountHandler } from "./input-token-count-handler.js";

vi.mock("../../runtime/observability/debug-logger.js", () => ({ traceDebug: vi.fn() }));
const SECRET = "private prompt and provider error sk-secret";
const request: ModelGatewayRequest = {
  debugRequestId: "request-count-test", modelStep: "capability.controls",
  messages: [
    { role: "user", content: SECRET },
    { role: "assistant", content: "", toolCalls: [{ callId: "call-1", name: "read", arguments: JSON.stringify({ value: SECRET }) }] },
    { role: "tool", content: SECRET, toolCallId: "call-1", toolName: "read" },
  ],
  format: { type: "json_schema", name: "fixture", schema: { type: "object", description: SECRET } },
};
const counted = { kind: "counted" as const, inputTokens: 42, providerEnvelopeFingerprint: "fixture" };

beforeEach(() => {
  vi.mocked(traceDebug).mockReset();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

function fixture(
  countInputTokens: NonNullable<ModelProviderAdapter["countInputTokens"]>,
  fetchImpl = vi.fn<typeof fetch>(async () => new Response("ok")),
  measurements?: InputTokenMeasurementStore,
) {
  const invoke = vi.fn();
  const handler = createInputTokenCountHandler({
    fetchImpl,
    modelPolicy: {
      providers: { fixture: { type: "count-fixture" } },
      profiles: { fixture: { provider: "fixture", model: "fixture-model", contextWindowTokens: 32000 } },
      defaults: { profileId: "fixture" },
    },
    providerAdapters: createModelProviderAdapterRegistry([{
      type: "count-fixture", supportsImageInput: false, countInputTokens,
      invoke,
    }]),
  }, measurements);
  const response: GatewayResponse & { body: string } = {
    body: "", setHeader: vi.fn(),
    write(chunk) { this.body += chunk; },
    end(chunk = "") { this.body += chunk; },
  };
  return { handler, response, fetchImpl, invoke };
}

function failure() {
  const calls = vi.mocked(traceDebug).mock.calls.filter(
    ([scope, event]) => scope === "model-gateway.server" && event === "input_tokens.request.failed",
  );
  expect(calls).toHaveLength(1);
  expect(JSON.stringify(calls)).not.toContain(SECRET);
  return calls[0]![2]!;
}

test("captures nested connect timeouts without claiming an upstream HTTP 500", async () => {
  const inner = Object.assign(new Error(SECRET), { code: "ETIMEDOUT", errno: -110 });
  const aggregate = Object.assign(new AggregateError([inner], SECRET), { code: "ETIMEDOUT" });
  const error = new TypeError(SECRET, { cause: aggregate });
  const f = fixture(async ({ fetchImpl }) => {
    await fetchImpl("https://provider.test/input_tokens", { method: "POST", body: SECRET });
    return counted;
  }, vi.fn<typeof fetch>().mockRejectedValue(error));
  await f.handler(request, f.response);
  expect(f.response.statusCode).toBe(500);
  expect(f.response.body).toBe("server error");
  expect(console.error).toHaveBeenCalledWith(error);
  expect(failure()).toMatchObject({
    requestId: "request-count-test", modelStep: "capability.controls",
    provider: "count-fixture", profileId: "fixture", model: "fixture-model",
    phase: "provider_count", failureKind: "exception", aborted: false,
    requestShape: { messageCount: 3, contentChars: SECRET.length * 2, toolCallCount: 1, toolResultCount: 1 },
    upstream: { attempted: true, responseReceived: false, requestBytes: Buffer.byteLength(SECRET),
      errors: [{ type: "TypeError", relation: "error" },
        { type: "AggregateError", relation: "cause", code: "ETIMEDOUT", aggregateErrorCount: 1 },
        { type: "Error", relation: "aggregate", code: "ETIMEDOUT", errno: -110 }] },
  });
  expect(failure().upstream).not.toHaveProperty("statusCode");
});

test("distinguishes an upstream HTTP500 and retains its safe request ID without reading its body", async () => {
  const upstream = new Response(SECRET, { status: 500, headers: {
    "x-request-id": "req_provider-123", Authorization: SECRET, "set-cookie": SECRET,
  } });
  const f = fixture(async ({ fetchImpl }) => {
    const response = await fetchImpl("https://provider.test/input_tokens", { body: SECRET });
    expect(response.bodyUsed).toBe(false);
    return { kind: "error", statusCode: response.status, message: "original provider failure" };
  }, vi.fn<typeof fetch>().mockResolvedValue(upstream));
  await f.handler(request, f.response);
  expect(f.response.statusCode).toBe(500);
  expect(f.response.body).toBe("original provider failure");
  expect(failure()).toMatchObject({
    failureKind: "provider_result", statusCode: 500,
    upstream: { responseReceived: true, statusCode: 500, requestId: "req_provider-123" },
  });
});

test("records a local provider exception before fetch without invented upstream metadata", async () => {
  const error = new SyntaxError(SECRET);
  const f = fixture(async () => { throw error; });
  await f.handler(request, f.response);
  expect(f.fetchImpl).not.toHaveBeenCalled();
  expect(f.response.body).toBe("server error");
  expect(failure()).toMatchObject({ phase: "provider_count", upstream: {}, errors: [{ type: "SyntaxError" }] });
});

test("records a local measurement failure after a successful fetch separately", async () => {
  const error = new RangeError(SECRET);
  const measurements: InputTokenMeasurementStore = {
    resolve: vi.fn(), record: vi.fn(() => { throw error; }),
  };
  const f = fixture(async ({ fetchImpl }) => {
    await fetchImpl("https://provider.test/input_tokens");
    return counted;
  }, undefined, measurements);
  await f.handler(request, f.response);
  expect(f.response.body).toBe("server error");
  expect(failure()).toMatchObject({
    phase: "measurement_record", failureKind: "exception",
    upstream: { responseReceived: true, statusCode: 200 }, errors: [{ type: "RangeError" }],
  });
});

test("keeps abort response silent and preserves the original abort error", async () => {
  const controller = new AbortController();
  const error = new Error(SECRET);
  const f = fixture(async ({ fetchImpl }) => {
    await fetchImpl("https://provider.test/input_tokens");
    return counted;
  }, vi.fn<typeof fetch>(async () => { controller.abort(error); throw error; }));
  await f.handler(request, f.response, { abortSignal: controller.signal });
  expect(f.response.body).toBe("");
  expect(f.response.statusCode).toBeUndefined();
  expect(console.error).not.toHaveBeenCalled();
  expect(failure()).toMatchObject({ aborted: true, upstream: { responseReceived: false } });
});

test("success retains the existing count response and emits no extra diagnostic event", async () => {
  const f = fixture(async ({ fetchImpl }) => {
    await fetchImpl("https://provider.test/input_tokens");
    return counted;
  });
  await f.handler(request, f.response);
  expect(f.response.statusCode).toBe(200);
  expect(JSON.parse(f.response.body)).toMatchObject({ inputTokens: 42, model: "fixture-model" });
  expect(vi.mocked(traceDebug).mock.calls.map(([, event]) => event)).toEqual(["model.input_tokens.counted"]);
});

test("unsafe header IDs and arbitrary error properties never enter diagnostics", async () => {
  const f = fixture(async ({ fetchImpl }) => {
    await fetchImpl("https://provider.test/input_tokens");
    throw Object.assign(new Error(SECRET), { code: SECRET, headers: { Authorization: SECRET }, body: SECRET });
  }, vi.fn<typeof fetch>().mockResolvedValue(new Response(SECRET, {
    status: 200, headers: { "x-request-id": SECRET },
  })));
  await f.handler(request, f.response);
  expect(failure().upstream).not.toHaveProperty("requestId", SECRET);
  expect(failure().errors).toEqual([{ relation: "error", type: "Error" }]);
});

test("throwing diagnostic sinks cannot replace the terminal response", async () => {
  vi.mocked(traceDebug).mockImplementation(() => { throw new Error("diagnostic sink failed"); });
  const f = fixture(async () => { throw new TypeError(SECRET); });
  await f.handler(request, f.response);
  expect(f.response.statusCode).toBe(500);
  expect(f.response.body).toBe("server error");
});

const countUrl = "https://provider.test/v1/input_tokens";
type CountAdapter = NonNullable<ModelProviderAdapter["countInputTokens"]>;

function resetBeforeResponse() {
  return new TypeError(SECRET, {
    cause: Object.assign(new Error(SECRET), { code: "ECONNRESET" }),
  });
}

const countWithProvider: CountAdapter = async ({ abortSignal, fetchInputTokenCount, fetchImpl }) => {
  const upstream = await (fetchInputTokenCount ?? fetchImpl)(countUrl, {
    method: "POST", body: SECRET, headers: { Authorization: SECRET }, signal: abortSignal,
  });
  if (!upstream.ok) return { kind: "error", statusCode: upstream.status, message: "count rejected" };
  const result = await upstream.json() as { input_tokens: number };
  return { ...counted, inputTokens: result.input_tokens };
};

function retryOutcomes() {
  const calls = vi.mocked(traceDebug).mock.calls.filter(
    ([scope, event]) => scope === "model-gateway.server" && event === "input_tokens.transport_retry",
  );
  expect(JSON.stringify(calls)).not.toContain(SECRET);
  return calls.map(([, , detail]) => detail?.outcome);
}

test("repeats only the count transport with the same body and signal and records one measurement", async () => {
  const provider = vi.fn(countWithProvider);
  const measurements = { record: vi.fn(), resolve: vi.fn() };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockRejectedValueOnce(resetBeforeResponse())
    .mockResolvedValueOnce(Response.json({ input_tokens: 61 }));
  const f = fixture(provider, fetch, measurements);
  const caller = new AbortController();

  await f.handler(request, f.response, { abortSignal: caller.signal });

  expect(f.response.statusCode).toBe(200);
  expect(JSON.parse(f.response.body).inputTokens).toBe(61);
  expect(provider).toHaveBeenCalledOnce();
  expect(f.invoke).not.toHaveBeenCalled();
  expect(measurements.record).toHaveBeenCalledOnce();
  expect(measurements.record.mock.calls[0]?.[1]).toMatchObject({ inputTokens: 61 });
  expect(fetch).toHaveBeenCalledTimes(2);
  const [first, retry] = fetch.mock.calls;
  expect(first?.[0]).toBe(countUrl);
  expect(first?.[1]).toMatchObject({ method: "POST", body: SECRET, headers: { Authorization: SECRET } });
  expect(first?.[1]?.signal).toBe(caller.signal);
  expect(retry).toEqual(first);
  expect(retry?.[1]?.signal).toBe(first?.[1]?.signal);
  expect(retryOutcomes()).toEqual(["started", "response_received"]);
});

test("the second reset preserves the terminal error and exhausts the single transport retry", async () => {
  const last = resetBeforeResponse();
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValueOnce(resetBeforeResponse()).mockRejectedValue(last);
  const measurements = { record: vi.fn(), resolve: vi.fn() };
  const f = fixture(countWithProvider, fetch, measurements);
  await f.handler(request, f.response);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(measurements.record).not.toHaveBeenCalled();
  expect(f.response.statusCode).toBe(500);
  expect(console.error).toHaveBeenCalledWith(last);
  expect(failure()).toMatchObject({ upstream: { responseReceived: false } });
  expect(retryOutcomes()).toEqual(["started", "failed"]);
});

test.each(["cancel", "deadline"] as const)("an in-flight %s suppresses retry after a reset", async (stop) => {
  const caller = new AbortController();
  const signal = stop === "deadline" ? AbortSignal.timeout(10) : caller.signal;
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    if (stop === "cancel") caller.abort();
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    }
    throw resetBeforeResponse();
  });
  const f = fixture(countWithProvider, fetch);
  await f.handler(request, f.response, { abortSignal: signal });
  expect(signal.aborted).toBe(true);
  expect(fetch).toHaveBeenCalledOnce();
  expect(f.response.body).toBe("");
  expect(retryOutcomes()).toEqual([]);
});

test.each([400, 500])("an HTTP %i is a provider response and is never a reset retry", async (status) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(SECRET, { status }));
  const f = fixture(countWithProvider, fetch);
  await f.handler(request, f.response);
  expect(f.response.statusCode).toBe(status);
  expect(fetch).toHaveBeenCalledOnce();
  expect(retryOutcomes()).toEqual([]);
});

test("a reset reading a count body after headers does not resend the measurement", async () => {
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(resetBeforeResponse()); } });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response(body));
  const f = fixture(countWithProvider, fetch);
  await f.handler(request, f.response);
  expect(f.response.statusCode).toBe(500);
  expect(failure()).toMatchObject({ upstream: { responseReceived: true, statusCode: 200 } });
  expect(fetch).toHaveBeenCalledOnce();
  expect(retryOutcomes()).toEqual([]);
});

test.each([
  ["socket error text", new TypeError("ECONNRESET")],
  ["timeout transport code", Object.assign(new Error(), { code: "ETIMEDOUT" })],
  ["abort error with reset cause", Object.assign(new Error(SECRET, { cause: resetBeforeResponse() }), { name: "AbortError" })],
])("preserves %s without a count retry", async (_, error) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(error);
  const f = fixture(countWithProvider, fetch);
  await f.handler(request, f.response);
  expect(fetch).toHaveBeenCalledOnce();
  expect(retryOutcomes()).toEqual([]);
});

test("a provider preflight reset never uses the native count retry", async () => {
  const f = fixture(async (params) => {
    await params.fetchImpl("https://provider.test/apply-template", { method: "POST", body: SECRET });
    return countWithProvider(params);
  }, vi.fn<typeof globalThis.fetch>().mockRejectedValue(resetBeforeResponse()));
  await f.handler(request, f.response);
  expect(f.fetchImpl).toHaveBeenCalledOnce();
  expect(retryOutcomes()).toEqual([]);
});

test("a single-use count body stays on the existing error path when fetch rejects", async () => {
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
  const f = fixture(async ({ fetchInputTokenCount, fetchImpl }) => {
    await (fetchInputTokenCount ?? fetchImpl)(countUrl, { method: "POST", body });
    return counted;
  }, vi.fn<typeof globalThis.fetch>().mockRejectedValue(resetBeforeResponse()));
  await f.handler(request, f.response);
  expect(f.response.statusCode).toBe(500);
  expect(f.fetchImpl).toHaveBeenCalledOnce();
  expect(retryOutcomes()).toEqual([]);
});
