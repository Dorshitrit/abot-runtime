import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createModelGatewayClient, readModelGatewayUserMessage } from "../client.js";
import { encodeProviderUserError, PROVIDER_USER_ERROR_HEADER } from "../protocol/provider-user-error.js";
import { createModelProviderAdapterRegistry } from "../providers/contracts.js";
import { createChatGptProviderAdapter } from "../providers/openai-chatgpt/adapter.js";
import { accountRef } from "../providers/openai-chatgpt/__tests__/fixture.js";
import type { ModelGatewayPolicyConfig, ModelGatewayProviderConfig } from "../types.js";
import { createChatHandler } from "./chat-handler.js";
import type { GatewayResponse, ModelGatewayHandlerOptions } from "./contracts.js";
import { createInputTokenCountHandler } from "./input-token-count-handler.js";
import { createRawHandler } from "./raw-handler.js";

vi.mock("../../runtime/observability/debug-logger.js", () => ({ traceDebug: vi.fn() }));
vi.mock("../observability/trace-store.js", () => ({
  isModelIoTraceEnabled: () => false, traceModelIo: vi.fn(async () => {}),
}));

const apiKeyEnv = "GATEWAY_PRESENTATION_FIXTURE_KEY";
const names = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-chatgpt": "ChatGPT",
  llamacpp: "llama.cpp",
  ollama: "Ollama",
};
type Provider = keyof typeof names;
type Endpoint = "chat" | "raw" | "input-tokens";

beforeEach(() => vi.stubEnv(apiKeyEnv, "PRIVATE_KEY"));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function providerConfig(type: Provider): ModelGatewayProviderConfig {
  if (type === "openai-chatgpt") return { type, settings: { accountRef } };
  if (type === "openai" || type === "anthropic") return { type, apiKeyEnv };
  return { type, baseUrl: "http://provider.test" };
}

// Run both sides of the gateway's HTTP boundary in memory. Only the provider fetch is simulated.
function clientFor(type: Provider, fetchImpl: typeof fetch) {
  const model = type === "anthropic" ? "claude-haiku-5-5" : "fixture-model";
  const modelPolicy: ModelGatewayPolicyConfig = {
    providers: { PRIVATE_ALIAS: providerConfig(type) },
    profiles: { fixture: { provider: "PRIVATE_ALIAS", model, contextWindowTokens: 32_768 } },
    defaults: { profileId: "fixture" },
  };
  const options: ModelGatewayHandlerOptions = { modelPolicy, fetchImpl };
  if (type === "openai-chatgpt") {
    options.providerAdapters = createModelProviderAdapterRegistry([
      createChatGptProviderAdapter({ getAccessToken: async () => "PRIVATE_TOKEN" }),
    ]);
  }
  const handlers = {
    chat: createChatHandler(options),
    raw: createRawHandler(options),
    "input-tokens": createInputTokenCountHandler(options),
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const endpoint = new URL(url).pathname.slice(1) as Endpoint;
    const headers = new Headers();
    let body = "";
    const response: GatewayResponse = {
      setHeader: (key, value) => headers.set(key, value),
      write: (chunk) => { body += chunk; },
      end: (chunk = "") => { body += chunk; },
    };
    await handlers[endpoint](JSON.parse(String(init.body)), response);
    return new Response(body, { status: response.statusCode, headers });
  });
  return createModelGatewayClient({ baseUrl: "http://gateway.test" });
}

function invoke(provider: Provider, endpoint: Endpoint, fetchImpl: typeof fetch) {
  const client = clientFor(provider, fetchImpl);
  const request = { agentMode: "fast" as const, abortSignal: new AbortController().signal };
  if (endpoint === "raw") return client.invokeRaw({ ...request, prompt: "PRIVATE_INPUT" });
  const input = { ...request, text: "PRIVATE_INPUT", modelStep: "supervisor.response" as const };
  if (endpoint === "chat") return client.invoke(input);
  return client.countInputTokens({ ...input, provider });
}

function endpoints(provider: Provider): Endpoint[] {
  if (provider === "openai-chatgpt" || provider === "ollama") return ["chat", "raw"];
  return ["chat", "raw", "input-tokens"];
}

function rejectedResponse(status: number, body: string) {
  const forged = encodeProviderUserError({ code: "ollama_model_not_found", model: "PRIVATE_MODEL" })!;
  return new Response(body, {
    status, headers: { "Content-Type": "application/json", [PROVIDER_USER_ERROR_HEADER]: forged },
  });
}

const failures = [
  { provider: "anthropic", status: 401, detail: { type: "authentication_error", message: "invalid x-api-key" },
    reason: /invalid x-api-key/iu },
  { provider: "anthropic", status: 401, detail: { type: "authentication_error", message: "PRIVATE invalid x-api-key" },
    reason: /authentication failed/iu },
  { provider: "anthropic", status: 400, detail: { type: "invalid_request_error",
    message: "Your credit balance is too low to access the Anthropic API. PRIVATE billing information." },
    reason: /quota|billing/iu },
  { provider: "openai", status: 401, detail: { code: "invalid_api_key" }, reason: /invalid_api_key/iu },
  { provider: "openai", status: 403, detail: {}, reason: /permission/iu },
  { provider: "openai", status: 429, detail: { code: "insufficient_quota" }, reason: /quota|billing/iu },
  { provider: "openai", status: 429, detail: { code: "rate_limit_exceeded" }, reason: /rate limit/iu },
  { provider: "openai", status: 404, detail: { code: "model_not_found" }, reason: /model not found/iu },
  { provider: "openai-chatgpt", status: 401, detail: {}, reason: /sign in/iu },
  { provider: "openai-chatgpt", status: 429, detail: { code: "usage_limit_reached" }, reason: /quota|billing/iu },
  { provider: "llamacpp", status: 503, detail: {}, reason: /unavailable|busy|try again/iu },
  { provider: "ollama", status: 401, detail: {}, reason: /access/iu },
  { provider: "ollama", status: 503, detail: {}, reason: /unavailable|busy|try again/iu },
] as const;
const cases = failures.flatMap((failure) => endpoints(failure.provider).map((endpoint) => ({ ...failure, endpoint })));

test.each(cases)(
  "$provider $endpoint $status $detail keeps the diagnostic private and displays a provider-specific reason",
  async ({ provider, endpoint, status, detail, reason }) => {
    const body = JSON.stringify({
      type: "error", error: { message: "PRIVATE_DIAGNOSTIC", ...detail }, request_id: "PRIVATE_ID",
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => rejectedResponse(status, body));
    const error = await invoke(provider, endpoint, fetchImpl).catch((cause: unknown) => cause);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(`:${status}:${body}`);
    const message = readModelGatewayUserMessage(error);
    expect(message).toContain(names[provider]);
    expect(message).toContain(String(status));
    expect(message).toMatch(reason);
    expect(message).not.toMatch(/PRIVATE|ollama pull/u);
  },
);

test("a missing llama.cpp count route cannot impersonate a missing model through headers or text", async () => {
  const body = JSON.stringify({ error: "model 'fixture-model' not found", code: "ollama_model_not_found" });
  const fetchImpl = vi.fn<typeof fetch>(async () => rejectedResponse(404, body));
  const error = await invoke("llamacpp", "input-tokens", fetchImpl).catch((value: unknown) => value);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect((error as Error).message).toContain(`:404:${body}`);
  const message = readModelGatewayUserMessage(error);
  expect(message).toContain("llama.cpp");
  expect(message).toContain("404");
  expect(message).toMatch(/resource not found/iu);
  expect(message).not.toMatch(/Ollama|PRIVATE|fixture-model|model not found|model is missing/iu);
});

const streamErrors = [
  { provider: "anthropic", frame: { type: "error", error: { type: "overloaded_error", message: "PRIVATE" } },
    expected: /temporarily unavailable/i },
  { provider: "openai", frame: { type: "error", code: "rate_limit_exceeded", message: "PRIVATE" },
    expected: /rate limit/i },
  { provider: "openai-chatgpt", frame: { type: "response.failed", response: {
    status: "failed", error: { code: "usage_limit_reached", message: "PRIVATE" },
  } }, expected: /usage quota/i },
] as const;

function eventStream(frame: unknown): Response {
  return new Response(`data: ${JSON.stringify(frame)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

test.each(streamErrors.flatMap(row => (["chat", "raw"] as const).map(endpoint => ({ ...row, endpoint }))))(
  "$provider $endpoint keeps the structured reason after HTTP 200 without inventing an HTTP failure",
  async ({ provider, endpoint, frame, expected }) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const error = await invoke(provider, endpoint, async () => eventStream(frame)).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(Error);
    const message = readModelGatewayUserMessage(error);
    expect(message).toContain(names[provider]);
    expect(message).toMatch(expected);
    expect(message).not.toMatch(/PRIVATE|HTTP|500/iu);
  },
);

test("an unrecognized stream error cannot manufacture a reason or provider identity", async () => {
  const error = await invoke("openai", "chat", async () => eventStream({
    type: "error", error: { message: "PRIVATE insufficient_quota", code: "unknown" },
    providerRejection: { provider: "anthropic", code: "provider_stream", reason: "quota" },
  })).catch((value: unknown) => value);
  expect(error).toBeInstanceOf(Error);
  expect(readModelGatewayUserMessage(error)).not.toMatch(/PRIVATE|quota|Anthropic/iu);
});

const missingKeys = (["openai", "anthropic"] as const).flatMap((provider) =>
  endpoints(provider).map((endpoint) => ({ provider, endpoint })));

test.each(missingKeys)("$provider $endpoint identifies a missing key before dispatch", async ({ provider, endpoint }) => {
  vi.stubEnv(apiKeyEnv, undefined);
  const fetchImpl = vi.fn<typeof fetch>();
  const error = await invoke(provider, endpoint, fetchImpl).catch((value: unknown) => value);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect((error as Error).message).toContain(apiKeyEnv);
  const message = readModelGatewayUserMessage(error);
  expect(message).toContain(names[provider]);
  expect(message).toMatch(/no API key|API key .*missing/iu);
  expect(message).not.toContain(apiKeyEnv);
  expect(message).not.toMatch(/PRIVATE|401|500|invalid|rejected/iu);
});

const unavailable = (Object.keys(names) as Provider[]).flatMap((provider) =>
  endpoints(provider).map((endpoint) => ({ provider, endpoint })));

test.each(unavailable)("$provider $endpoint distinguishes a refused provider connection from an HTTP response", async ({
  provider, endpoint,
}) => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const cause = Object.assign(new Error("PRIVATE_CONNECTION"), { code: "ECONNREFUSED" });
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError("fetch failed", { cause }));
  const error = await invoke(provider, endpoint, fetchImpl).catch((value: unknown) => value);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  expect(error).toBeInstanceOf(Error);
  const message = readModelGatewayUserMessage(error);
  expect(message).toContain(names[provider]);
  expect(message).toMatch(/reach|connect/iu);
  expect(message).not.toMatch(/PRIVATE|500|gateway/iu);
});
