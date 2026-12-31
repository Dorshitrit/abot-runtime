import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderStreamDisconnectionError } from "../../model-gateway/protocol/provider-stream-disconnection.js";
import { ModelStepSteeringSupersededError } from "../model/model-step-steering.js";
import { traceDebug } from "../observability/debug-logger.js";
import type { ModelGatewayInvokeParams } from "../ports.js";
import { ADMISSION_MESSAGES, createAdmissionFixture } from "./support/compaction-admission-fixture.js";

vi.mock("../observability/debug-logger.js", () => ({
  traceDebug: vi.fn(), configureDebugLogger: vi.fn(), resetDebugLoggerConfig: vi.fn(),
}));
beforeEach(() => { vi.useFakeTimers(); vi.clearAllMocks(); });
afterEach(() => vi.useRealTimers());

const loop = "private_reasoning ".repeat(504);
const jsonLoop = Array.from({ length: 8 }, (_, index) => JSON.stringify({ private_field: index })).join("");
const mixedJsonLoop = Array.from({ length: 16 }, (_, index) =>
  JSON.stringify({ private_field: { ["variant" + index % 3]: index } })).join("");
const loopEvents = () => vi.mocked(traceDebug).mock.calls.filter(([, name]) => name === "provider_stream.reasoning_loop");

function reasoningFixture(provider: string, modelStep: "execution.decision" | "supervisor.response" | "worker.decision" = "execution.decision") {
  const f = createAdmissionFixture({ modelStep, estimatorOnly: true });
  const policy = f.request.modelPolicy!;
  policy.providers!.provider = { type: provider };
  policy.profiles!.test!.generation = { temperature: 0.72 };
  const accept = vi.fn((text: string) => text);
  const start = () => f.invoker.invoke({
    modelStep, messages: ADMISSION_MESSAGES, boundSteeringVersion: 0, timeoutReason: "reasoning_timeout", accept,
    ...(modelStep === "worker.decision" ? {
      streamRepetition: { arrayPath: ["choices"], hasBoundTarget: () => true },
    } : {}),
  });
  return { ...f, accept, start };
}

async function bufferedAfterLoop(input: ModelGatewayInvokeParams) {
  input.onThinking?.(loop);
  input.onThinking?.("late delta");
  return { text: "stale answer", meta: {} };
}

function retryFixture(counts = [1_000, 1_050]) {
  const modelStep = "execution.decision";
  const f = createAdmissionFixture({ modelStep });
  f.request.modelPolicy!.providers!.provider = { type: "llamacpp" };
  f.countInputTokens.mockImplementation(async () => ({
    provider: "llamacpp", profileId: "test", model: "test-model", contextWindowTokens: 32_000,
    source: "provider_input_token_count", inputTokens: counts.shift() ?? 1_000,
  }));
  const tail = { role: "user" as const, content: "invocation metadata" };
  const input = {
    modelStep, messages: ADMISSION_MESSAGES, boundSteeringVersion: 0,
    promptCacheBoundaryBeforeMessage: ADMISSION_MESSAGES[1],
    createInvocationTailMessages: vi.fn(() => [tail]),
    reasoningRetryInstruction: "fixture retry guidance",
    timeoutReason: "decision_timeout", accept: (text: string) => text,
  } as const;
  return { ...f, input, tail, start: () => f.invoker.invoke(input) };
}

test("the retry sends exactly the remeasured candidate, retaining the original tail and cache boundary", async () => {
  const f = retryFixture();
  f.invoke.mockImplementationOnce(bufferedAfterLoop);
  const result = f.start();
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toBe("ok");
  const [first, second] = f.invoke.mock.calls.map(([input]) => input);
  expect(first!.messages).toEqual([...ADMISSION_MESSAGES, f.tail]);
  expect(second!.messages).toEqual([
    ...ADMISSION_MESSAGES, { role: "system", content: f.input.reasoningRetryInstruction }, f.tail,
  ]);
  expect(f.countInputTokens).toHaveBeenCalledTimes(2);
  expect(f.countInputTokens.mock.calls[1]![0].messages).toBe(second!.messages);
  expect(second!.promptCacheBoundaryBeforeMessageIndex).toBe(1);
  expect(f.input.createInvocationTailMessages).toHaveBeenCalledOnce();
  expect(second!.modelPolicy).toBe(first!.modelPolicy);
});

test.each([
  { kind: "matching", stream: jsonLoop, words: 16 },
  { kind: "alternating", stream: mixedJsonLoop, words: 48 },
])("$kind adjacent JSON cancels the attempt and uses one guided retry with a fresh detector", async ({ stream, words }) => {
  const f = retryFixture();
  f.invoke.mockImplementationOnce(async input => {
    input.onThinking?.(stream.slice(0, -1));
    expect(input.abortSignal.aborted).toBe(false);
    input.onThinking?.("}");
    expect(input.abortSignal.aborted).toBe(true);
    return { text: "stale answer", meta: {} };
  }).mockImplementationOnce(async input => {
    input.onThinking?.(stream.slice(stream.indexOf("}{") + 1));
    return { text: "answer", meta: {} };
  });
  const result = f.start();
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toBe("answer");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.invoke.mock.calls[1]![0].messages).toEqual([
    ...ADMISSION_MESSAGES, { role: "system", content: f.input.reasoningRetryInstruction }, f.tail,
  ]);
  expect(loopEvents()).toHaveLength(1);
  expect(loopEvents()[0]![2]).toMatchObject({ words, action: "cancel_attempt" });
  expect(JSON.stringify(loopEvents())).not.toContain("private_field");
});

test.each(["over budget", "count failed"])("falls back to the admitted input on %s", async reason => {
  const f = retryFixture([1_000, 32_000]);
  f.invoke.mockImplementationOnce(async input => {
    if (reason === "count failed") f.countInputTokens.mockRejectedValueOnce(new Error("unavailable"));
    return bufferedAfterLoop(input);
  });
  const result = f.start();
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toBe("ok");
  expect(f.countInputTokens).toHaveBeenCalledTimes(2);
  expect(f.invoke.mock.calls[1]![0].messages).toBe(f.invoke.mock.calls[0]![0].messages);
});

test.each(["disconnect", "array"])("%s recovery skips reasoning guidance and measurement", async cause => {
  const f = retryFixture();
  f.invoke.mockImplementationOnce(async input => {
    if (cause === "disconnect") {
      throw new ModelGatewayInvocationError("stream", "lost", { cause: new ProviderStreamDisconnectionError() });
    }
    input.onToken?.(JSON.stringify({ choices: Array(8).fill({ value: "same" }) }));
    return { text: "discard", meta: {} };
  });
  const result = f.invoker.invoke({
    ...f.input, streamRepetition: { arrayPath: ["choices"], hasBoundTarget: () => true },
  });
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toBe("ok");
  expect(f.countInputTokens).toHaveBeenCalledOnce();
  expect(f.invoke.mock.calls[1]![0].messages).toBe(f.invoke.mock.calls[0]![0].messages);
});

test.each(["timeout", "cancel", "steer"])("%s during hint measurement prevents a stale retry", async cause => {
  const f = retryFixture();
  f.invoke.mockImplementationOnce(async input => {
    f.countInputTokens.mockImplementationOnce(async () => {
      if (cause === "steer") {
        f.steering.append({ steerId: "new", text: "New direction." });
        throw new Error("count failed after steer");
      }
      return new Promise<never>(() => {});
    });
    return bufferedAfterLoop(input);
  });
  const result = f.start().catch((e: unknown) => e);
  await vi.advanceTimersByTimeAsync(250);
  expect(f.countInputTokens).toHaveBeenCalledTimes(2);
  const cancellation = new Error("cancelled");
  if (cause === "cancel") f.abort.abort(cancellation);
  if (cause === "timeout") await vi.advanceTimersByTimeAsync(19_750);
  const failure = await result;
  if (cause === "cancel") expect(failure).toBe(cancellation);
  if (cause === "timeout") expect(failure).toMatchObject({ name: "ModelStepTimeoutError" });
  if (cause === "steer") expect(failure).toBeInstanceOf(ModelStepSteeringSupersededError);
  expect(f.invoke).toHaveBeenCalledOnce();
});

test.each([
  ["llamacpp", "execution.decision"],
  ["ollama", "supervisor.response"],
] as const)("full %s reasoning retries %s once with unchanged inputs and a fresh trace", async (provider, step) => {
  const f = reasoningFixture(provider, step);
  f.invoke.mockImplementationOnce(bufferedAfterLoop).mockImplementationOnce(async input => {
    input.onThinking?.("new reasoning");
    return { text: "answer", meta: {} };
  });
  const result = f.start();
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toBe("answer");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  const first = f.invoke.mock.calls[0]![0];
  const second = f.invoke.mock.calls[1]![0];
  expect(first.abortSignal.aborted).toBe(true);
  expect(second.abortSignal.aborted).toBe(false);
  expect(second.messages).toBe(first.messages);
  expect(second.messages).toEqual(ADMISSION_MESSAGES);
  expect(second.modelPolicy).toBe(first.modelPolicy);
  expect(second.modelPolicy?.profiles?.test?.generation).toEqual({ temperature: 0.72 });
  expect(f.accept).toHaveBeenCalledOnce();
  expect(f.request.onThinkingDelta).not.toHaveBeenCalledWith("late delta");
  expect(f.request.onThinkingTrace).toHaveBeenLastCalledWith({ step, status: "completed", text: "new reasoning" });
  expect(loopEvents()).toHaveLength(1);
  expect(loopEvents()[0]![2]).toMatchObject({ words: 504, elapsedMs: expect.any(Number) });
  expect(JSON.stringify(loopEvents())).not.toContain("private_reasoning");
});

test.each(["openai", "anthropic", "unknown"])("summary or undeclared %s streams remain observable without interruption", async provider => {
  const f = reasoningFixture(provider);
  f.request.modelPolicy!.profiles!.test!.supportsThinking = true;
  f.invoke.mockImplementationOnce(async input => {
    input.onThinking?.(jsonLoop);
    input.onThinking?.(loop);
    return { text: "answer", meta: {} };
  });
  await expect(f.start()).resolves.toBe("answer");
  expect(f.request.onThinkingDelta).toHaveBeenCalledWith(jsonLoop);
  expect(f.request.onThinkingDelta).toHaveBeenCalledWith(loop);
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(loopEvents()).toHaveLength(0);
});

test("once content starts, later reasoning cannot replace the response", async () => {
  const f = reasoningFixture("llamacpp", "supervisor.response");
  f.invoke.mockImplementationOnce(async input => {
    input.onToken?.("answer");
    input.onThinking?.(jsonLoop);
    input.onThinking?.(loop);
    return { text: "answer", meta: {} };
  });
  await expect(f.start()).resolves.toBe("answer");
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(loopEvents()).toHaveLength(0);
});

test.each(["reasoning", "json", "disconnect", "array"])("a second %s failure cannot claim another stream retry", async cause => {
  const f = reasoningFixture("llamacpp", "worker.decision");
  f.invoke.mockImplementationOnce(bufferedAfterLoop).mockImplementationOnce(async input => {
    if (cause === "disconnect") throw new ModelGatewayInvocationError("stream", "lost", { cause: new ProviderStreamDisconnectionError() });
    if (cause === "array") input.onToken?.(JSON.stringify({ choices: Array(8).fill({ value: "same" }) }));
    if (cause === "reasoning") input.onThinking?.(loop);
    if (cause === "json") input.onThinking?.(jsonLoop);
    throw new DOMException("stream stopped", "AbortError");
  });
  const result = f.start().catch(error => error);
  await vi.advanceTimersByTimeAsync(500);
  const failure = await result;
  expect(failure).toMatchObject({ name: "ModelProviderFailure", stage: "model_provider_stream" });
  if (cause === "reasoning" || cause === "json") expect(failure.message).toBe("provider_stream_reasoning_loop");
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.accept).not.toHaveBeenCalled();
  expect(f.abort.signal.aborted).toBe(false);
});

test.each(["cancel", "steer", "timeout"])("%s during reasoning recovery blocks the stale retry", async cause => {
  const f = reasoningFixture("ollama");
  if (cause === "timeout") f.request.runnerConfig.steps["execution.decision"] = { timeoutMs: 100 };
  f.invoke.mockImplementationOnce(bufferedAfterLoop);
  const result = f.start().catch(error => error);
  await vi.advanceTimersByTimeAsync(50);
  const cancellation = new Error("request_cancelled");
  if (cause === "cancel") f.abort.abort(cancellation);
  if (cause === "steer") f.steering.append({ steerId: "new", text: "New direction." });
  await vi.advanceTimersByTimeAsync(250);
  const failure = await result;
  if (cause === "cancel") expect(failure).toBe(cancellation);
  if (cause === "steer") expect(failure).toBeInstanceOf(ModelStepSteeringSupersededError);
  if (cause === "timeout") expect(failure).toMatchObject({ name: "ModelStepTimeoutError", code: "reasoning_timeout" });
  expect(loopEvents()).toHaveLength(1);
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.accept).not.toHaveBeenCalled();
});
