import { afterEach, expect, test, vi } from "vitest";
import { encodeProviderUserError, PROVIDER_USER_ERROR_HEADER } from "../protocol/provider-user-error.js";
import { countModelGatewayInputTokensWithOptions } from "./input-token-count.js";
import { readModelGatewayUserMessage } from "./user-message.js";

vi.mock("../../runtime/observability/debug-logger.js", () => ({ traceDebug: vi.fn() }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function count(abortSignal: AbortSignal, content = "Test") {
  return countModelGatewayInputTokensWithOptions({
    provider: "anthropic", agentMode: "fast", modelStep: "supervisor.decision",
    messages: [{ role: "user", content }], abortSignal,
  }, { baseUrl: "http://gateway.test" });
}

function refusedCount() {
  const header = encodeProviderUserError({
    code: "provider_http", provider: "anthropic", status: 401, reason: "invalid_x_api_key",
  });
  if (!header) throw new Error("missing_fixture_header");
  return new Response("PRIVATE_DIAGNOSTIC", { status: 401, headers: { [PROVIDER_USER_ERROR_HEADER]: header } });
}

test("a private tool-media count suppresses diagnostics and even a valid presentation header", async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => refusedCount());
  vi.stubGlobal("fetch", fetchImpl);
  const content = '{"kind":"tool_image_v1","id":"PRIVATE_EVIDENCE"}';
  const error = await count(new AbortController().signal, content).catch((value: unknown) => value);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(error).toMatchObject({ message: "bridge_input_token_count_failed:401:tool_media_provider_error: content omitted" });
  expect(readModelGatewayUserMessage(error)).toContain("HTTP 401");
  expect(readModelGatewayUserMessage(error)).not.toMatch(/PRIVATE|Anthropic|x-api-key/u);
});

test("a count transport failure keeps the original error and a separate gateway explanation", async () => {
  const failure = new TypeError("PRIVATE_TRANSPORT_DETAIL");
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(failure);
  vi.stubGlobal("fetch", fetchImpl);
  await expect(count(new AbortController().signal)).rejects.toBe(failure);
  expect(fetchImpl).toHaveBeenCalledOnce();
  expect(readModelGatewayUserMessage(failure)).toMatch(/reach the model gateway/iu);
  expect(readModelGatewayUserMessage(failure)).not.toMatch(/PRIVATE|Anthropic/u);
});

test.each(["fetch", "headers", "body"] as const)(
  "count cancellation during %s retains the abort reason without a failure explanation", async (phase) => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      const response = refusedCount();
      if (phase === "body") {
        vi.spyOn(response, "text").mockImplementation(async () => {
          controller.abort(reason);
          throw reason;
        });
        return response;
      }
      controller.abort(reason);
      if (phase === "fetch") throw reason;
      return response;
    });
    vi.stubGlobal("fetch", fetchImpl);
    await expect(count(controller.signal)).rejects.toBe(reason);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(readModelGatewayUserMessage(reason)).toBeUndefined();
  },
);
