import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelStep } from "../../shared/model-steps.js";
import { parseRequestRunnerConfig } from "../config/runner/versioned-config.js";
import { MODEL_STEP_TIMED_OUT_EVENT } from "../model/model-step-timeout-event.js";
import { ModelStepTimeoutError } from "../steps/model-step-timeout.js";
import { ADMISSION_MESSAGES, createAdmissionFixture } from "./support/compaction-admission-fixture.js";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => vi.useRealTimers());

async function start(options: {
  step?: ModelStep;
  provider?: string;
  defaultMs?: number;
  stepMs?: number;
  calibrationMs?: number;
} = {}) {
  const modelStep = options.step ?? "execution.decision";
  const f = createAdmissionFixture({ modelStep, estimatorOnly: true });
  const policy = f.request.modelPolicy!;
  policy.providers!.provider = { type: options.provider ?? "llamacpp" };
  if (options.calibrationMs) policy.profiles!.test!.calibration = { [modelStep]: { timeoutMs: options.calibrationMs } };
  const runner = f.request.runnerConfig;
  runner.steps = parseRequestRunnerConfig({
    schemaVersion: 2, models: runner.models, context: runner.context,
    stepDefaults: { timeoutMs: options.defaultMs ?? 90_000 },
    steps: options.stepMs ? { [modelStep]: { timeoutMs: options.stepMs } } : {},
  }, "request-runner.config.json").steps;
  let finish!: () => void;
  f.invoke.mockImplementation(input => new Promise((resolve, reject) => {
    finish = () => resolve({ text: "answer", meta: {} });
    input.abortSignal.addEventListener("abort", () => reject(input.abortSignal.reason), { once: true });
  }));
  const accept = vi.fn((text: string) => text);
  const result = f.invoker.invoke({
    modelStep, messages: ADMISSION_MESSAGES, timeoutReason: "decision_deadline", accept,
  }).catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  const current = () => f.invoke.mock.calls.at(-1)![0];
  const events = () => f.events.filter(([name]) => name === MODEL_STEP_TIMED_OUT_EVENT).map(([, event]) => event);
  const expectTimeoutIn = async (remainingMs: number) => {
    await vi.advanceTimersByTimeAsync(remainingMs - 1);
    expect(current().abortSignal.aborted).toBe(false);
    expect(events()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(current().abortSignal.aborted).toBe(true);
    expect(await result).toBeInstanceOf(ModelStepTimeoutError);
    expect(events()).toHaveLength(1);
    expect(accept).not.toHaveBeenCalled();
  };
  return { ...f, current, events, expectTimeoutIn, result, finish: () => finish() };
}

test.each([
  ["llamacpp", "execution.decision"], ["ollama", "supervisor.decision"],
  ["llamacpp", "worker.decision"], ["ollama", "auditor.decision"],
] as const)("%s %s can finish beyond the inherited deadline while reasoning advances", async (provider, step) => {
  const f = await start({ provider, step });
  await vi.advanceTimersByTimeAsync(80_000);
  f.current().onThinking?.("ראש");
  f.current().onThinking?.("ון ");
  await vi.advanceTimersByTimeAsync(80_000);
  f.current().onThinking?.("next ");
  await vi.advanceTimersByTimeAsync(80_000);
  f.finish();
  expect(await f.result).toBe("answer");
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(f.events()).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

test("only a completed word moves the deadline and the original runner receipt survives", async () => {
  const f = await start();
  await vi.advanceTimersByTimeAsync(40_000);
  f.current().onThinking?.("progress ");
  await vi.advanceTimersByTimeAsync(70_000);
  f.current().onThinking?.("...   unfinished");
  await f.expectTimeoutIn(20_000);
  expect(f.events()[0]).toMatchObject({
    modelStep: "execution.decision", timeoutMs: 90_000, configuredTimeoutMs: 90_000, timeoutSource: "runner",
  });
});

test.each(["silent", "partial", "content"])("%s stream does not extend the first deadline", async mode => {
  const f = await start();
  await vi.advanceTimersByTimeAsync(80_000);
  if (mode === "partial") f.current().onThinking?.("incomplete");
  if (mode === "content") {
    f.current().onToken?.("answer");
    f.current().onThinking?.("too late ");
  }
  await f.expectTimeoutIn(10_000);
});

test.each([
  [{ provider: "openai" }, 90_000, "runner"],
  [{ provider: "anthropic" }, 90_000, "runner"],
  [{ step: "supervisor.response" }, 90_000, "runner"],
  [{ stepMs: 90_000 }, 90_000, "runner"],
  [{ calibrationMs: 120_000 }, 120_000, "model_calibration"],
  [{ defaultMs: 420_000 }, 420_000, "runner"],
] as const)("preserves the fixed deadline for %j", async (options, deadline, timeoutSource) => {
  const f = await start(options);
  await vi.advanceTimersByTimeAsync(60_000);
  f.current().onThinking?.("progress ");
  await f.expectTimeoutIn(deadline - 60_000);
  expect(f.events()[0]).toMatchObject({ timeoutMs: deadline, timeoutSource });
});

test("the first stream and its only replacement share the six-minute ceiling", async () => {
  const f = await start();
  await vi.advanceTimersByTimeAsync(80_000);
  f.current().onThinking?.("starting ");
  await vi.advanceTimersByTimeAsync(75_000);
  const first = f.current();
  first.onThinking?.("loop ".repeat(510));
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.abortSignal.aborted).toBe(true);
  expect(f.invoke).toHaveBeenCalledTimes(2);
  for (const word of ["second ", "still ", "moving "]) {
    f.current().onThinking?.(word);
    await vi.advanceTimersByTimeAsync(60_000);
  }
  await f.expectTimeoutIn(20_000);
  expect(f.invoke).toHaveBeenCalledTimes(2);
});

test("cancellation overrides an extended deadline without recording a timeout", async () => {
  const f = await start({ provider: "ollama" });
  await vi.advanceTimersByTimeAsync(80_000);
  f.current().onThinking?.("progress ");
  await vi.advanceTimersByTimeAsync(20_000);
  const reason = new Error("cancelled");
  f.abort.abort(reason);
  expect(await f.result).toBe(reason);
  await vi.advanceTimersByTimeAsync(360_000);
  expect(f.events()).toEqual([]);
  expect(f.invoke).toHaveBeenCalledOnce();
});
