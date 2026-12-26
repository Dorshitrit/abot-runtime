import { afterEach, expect, test, vi } from "vitest";
import { ModelGatewayOutputLimitError } from "../../client/invocation-error.js";
import { applyStreamLine } from "../../client/stream-parser.js";
import { resolveModelInvocation } from "../../policy/invocation-policy.js";
import type { ModelGatewayEvent, ModelGatewayRequest } from "../../types.js";
import { finalMessage, invoke, request, response } from "../openai-chatgpt/__tests__/fixture.js";
import { createOpenAIProviderAdapter } from "./adapter.js";
import { controlsFormat, functionCall, nativeRequest, preamble } from "./__tests__/native-function-fixture.js";

const reason = "max_output_tokens";
const partial = {
  status: "incomplete", output: [functionCall], incomplete_details: { reason },
  usage: { input_tokens: 655, output_tokens: 2048, total_tokens: 2703 },
};
const visibleText = [
  { type: "response.output_item.added", output_index: 0, item: finalMessage },
  { type: "response.output_text.delta", output_index: 0, item_id: finalMessage.id, delta: "answer" },
];

afterEach(() => vi.unstubAllEnvs());

async function chat(
  provider: "openai" | "openai-chatgpt",
  terminal: unknown,
  modelStep = "capability.controls",
  mode: "structured" | "text" = "structured",
) {
  vi.stubEnv("NATIVE_TEST_KEY", "fixture-only");
  const format = mode === "structured" ? controlsFormat : undefined;
  const fetchImpl = async () => response([...(format ? preamble : visibleText), terminal]);
  const requestBody: ModelGatewayRequest = { ...nativeRequest, modelStep, format };
  const result = provider === "openai"
    ? await createOpenAIProviderAdapter().invoke({
        endpoint: "chat", requestBody, invocation: resolveModelInvocation(requestBody), fetchImpl,
      })
    : await invoke(fetchImpl, { ...request, modelStep, format }, "chat");
  if (result.kind !== "chat") throw new Error("Expected chat stream");
  const events: ModelGatewayEvent[] = [];
  await result.stream({ emit: (event) => events.push(event) });
  return events;
}

test("native controls discard even complete-looking arguments and report the cutoff with usage", async () => {
  const events = await chat("openai", { type: "response.incomplete", response: partial });
  expect(events).toEqual([{
    type: "done", done: true, doneReason: reason,
    usage: { inputTokens: 655, outputTokens: 2048, totalTokens: 2703 },
  }]);
});

test.each(["capability.controls", "execution.decision", "supervisor.decision"])(
  "strict ChatGPT %s carries the verified limit as a typed failure", async (modelStep) => {
    const events = await chat("openai-chatgpt", { type: "response.incomplete", response: partial }, modelStep);
    expect(events).toEqual([{
      type: "error", error: "openai response incomplete: max_output_tokens", providerCompletionReason: reason,
    }]);
    expect(() => applyStreamLine(JSON.stringify(events[0]), {}, "")).toThrow(ModelGatewayOutputLimitError);
    await expect(invoke(async () => response([...preamble, { type: "response.incomplete", response: partial }]),
      { ...request, modelStep, format: controlsFormat }, "raw")).rejects.toThrow("openai response incomplete");
  },
);

test.each(["openai", "openai-chatgpt"] as const)("%s does not classify other terminals as output limits", async (provider) => {
  const invalid = [
    { ...partial, status: "failed" },
    { ...partial, error: { message: reason } },
    { ...partial, incomplete_details: { reason: "content_filter" } },
    { ...partial, incomplete_details: { reason: "max_output_tokens_extra" } },
    { ...partial, incomplete_details: { reason: " max_output_tokens " } },
    { ...partial, output: [{ type: "message", content: [{ type: "refusal", refusal: "declined" }] }] },
    ...(provider === "openai-chatgpt" ? [{ ...partial, status: undefined }] : []),
  ];
  for (const terminal of [
    ...invalid.map((response) => ({ type: "response.incomplete", response })),
    { type: "response.failed", response: { error: { message: reason } } },
    { type: "error", message: reason, providerCompletionReason: reason },
  ]) {
    const events = await chat(provider, terminal);
    expect(events).toEqual([{ type: "error", error: expect.any(String) }]);
    expect(() => applyStreamLine(JSON.stringify(events[0]), {}, "")).not.toThrow(ModelGatewayOutputLimitError);
  }
});

test.each(["openai", "openai-chatgpt"] as const)(
  "%s rejects contradictory cutoff metadata even after visible text", async (provider) => {
    const cutoff = { ...partial, output: [finalMessage] };
    for (const modelStep of ["execution.response", "supervisor.response", "worker.result", "custom.text"]) {
      for (const invalid of [
        { ...cutoff, status: "completed" },
        { ...cutoff, error: { message: reason } },
        { ...cutoff, incomplete_details: { reason: "content_filter" } },
        { ...cutoff, incomplete_details: { reason: " max_output_tokens " } },
        { ...cutoff, output: [finalMessage, { type: "message", content: [{ type: "refusal" }] }] },
        ...(provider === "openai-chatgpt" ? [{ ...cutoff, status: undefined }] : []),
      ]) {
        const events = await chat(provider, { type: "response.incomplete", response: invalid }, modelStep, "text");
        expect(events).toContainEqual({ type: "content", text: "answer" });
        expect(events.filter((event) => event.type !== "content")).toEqual([
          { type: "error", error: expect.any(String) },
        ]);
      }
    }
  },
);

test.each(["openai", "openai-chatgpt"] as const)(
  "%s preserves a verified final answer cutoff with usage", async (provider) => {
    const terminal = { type: "response.incomplete", response: { ...partial, output: [finalMessage], error: null } };
    const events = await chat(provider, terminal, "execution.response", "text");
    expect(events).toEqual([
      { type: "content", text: "answer" },
      { type: "done", done: true, doneReason: reason, usage: { inputTokens: 655, outputTokens: 2048, totalTokens: 2703 } },
    ]);
  },
);
