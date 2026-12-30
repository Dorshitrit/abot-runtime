import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MODEL_STEP_TIMED_OUT_EVENT } from "../model/model-step-timeout-event.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { executionControlsLifecycleFixture } from "./support/execution-controls-lifecycle-fixture.js";
import { readInvalidOutputCapsules } from "./support/invalid-output-request.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => {
  configureDebugLogger({ enabled: false });
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  resetDebugLoggerConfig();
});

const timeoutMs = 20_000;

function runWithStalledControls(stalledAttempts: number) {
  // Select a source read followed by a mutation, with both inputs fitting admission.
  const fixture = executionControlsLifecycleFixture({ boundary: "compaction" });
  fixture.countInputTokens.mockResolvedValue({
    inputTokens: 1_000, profileId: "controls-lifecycle", provider: "openai",
    model: "controls-lifecycle-test", contextWindowTokens: 32_000, source: "provider_input_token_count",
  });
  const normalInvoke = fixture.invoke.getMockImplementation()!;
  const signals: AbortSignal[] = [];
  let entered!: () => void;
  const firstAttemptStarted = new Promise<void>((resolve) => { entered = resolve; });
  fixture.invoke.mockImplementation(async (input) => {
    if (input.modelStep !== "capability.controls") return normalInvoke(input);
    signals.push(input.abortSignal);
    entered();
    if (signals.length > stalledAttempts) return normalInvoke(input);
    return new Promise<never>((_, reject) => {
      input.abortSignal.addEventListener("abort", () => reject(input.abortSignal.reason), { once: true });
    });
  });
  const parent = new AbortController();
  const request = deriveTestRequestExecutionScope(fixture.makeRequest(), { abortSignal: parent.signal });
  const result = runRequestRunner(request);
  // The fake clock can settle the runner before the test awaits its terminal outcome.
  void result.catch(() => {});
  const timeouts = () => fixture.events.filter(({ name }) => name === MODEL_STEP_TIMED_OUT_EVENT);
  return { fixture, parent, signals, firstAttemptStarted, result, timeouts };
}

test("one fresh controls attempt prepares and dispatches the selected mutation exactly once", async () => {
  const run = runWithStalledControls(1);
  await run.firstAttemptStarted;
  expect(run.fixture.sourceExecute).toHaveBeenCalledOnce();
  expect(run.fixture.prepare).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(timeoutMs);
  await expect(run.result).resolves.toMatchObject({ output: "The request settled." });
  expect(run.signals).toHaveLength(2);
  expect(run.signals[0]).not.toBe(run.signals[1]);
  expect(run.signals[0]!.aborted).toBe(true);
  expect(run.signals[1]!.aborted).toBe(false);
  const attempts = run.fixture.events.filter(({ name, data }) =>
    name === "context.window.snapshot" && data?.modelStep === "capability.controls");
  expect(attempts).toHaveLength(2);
  expect(run.timeouts()).toMatchObject([{ data: {
    modelStep: "capability.controls", timeoutMs, retryScheduled: true,
    invocationId: attempts[0]!.data!.invocationId, issueId: run.signals[0]!.reason.issueId,
  } }]);
  expect(run.fixture.events.indexOf(run.timeouts()[0]!)).toBeLessThan(run.fixture.events.indexOf(attempts[1]!));
  expect(run.fixture.sourceExecute).toHaveBeenCalledOnce();
  expect(run.fixture.prepare).toHaveBeenCalledOnce();
  expect(run.fixture.performed).toHaveBeenCalledExactlyOnceWith("capability-execution-2",
    { scope: "project", target: "chosen/report.txt" });
});

test("two controls deadlines return the unexecuted selection to EA with its timeout cause", async () => {
  const run = runWithStalledControls(2);
  await run.firstAttemptStarted;
  await vi.advanceTimersByTimeAsync(2 * timeoutMs);
  await expect(run.result).resolves.toMatchObject({ output: "The request settled." });
  expect(run.signals).toHaveLength(2);
  const notices = run.timeouts().map(({ data }) => data);
  expect(notices).toMatchObject([
    { retryScheduled: true, invocationId: expect.any(String), issueId: run.signals[0]!.reason.issueId },
    { invocationId: expect.any(String), issueId: run.signals[1]!.reason.issueId },
  ]);
  expect(notices[1]).not.toHaveProperty("retryScheduled");
  expect(notices[1]!.invocationId).not.toBe(notices[0]!.invocationId);
  expect(notices[1]!.issueId).not.toBe(notices[0]!.issueId);
  expect(run.fixture.sourceExecute).toHaveBeenCalledOnce();
  expect(run.fixture.prepare).not.toHaveBeenCalled();
  expect(run.fixture.performed).not.toHaveBeenCalled();
  const nextDecision = run.fixture.invoke.mock.calls.map(([input]) => input)
    .filter((input) => input.modelStep === "execution.decision").at(-1)!;
  expect(readInvalidOutputCapsules(nextDecision, "runtime_execution_state_v1")).toContainEqual(
    expect.objectContaining({ capabilitySelectionReconsideration: expect.objectContaining({
      executionOccurred: false, cause: expect.objectContaining({ kind: "refinement_timeout" }),
    }) }),
  );
});

test("cancelling the request during controls preparation suppresses rescue and dispatch", async () => {
  const run = runWithStalledControls(1);
  await run.firstAttemptStarted;
  const reason = new Error("request_cancelled");
  run.parent.abort(reason);
  await expect(run.result).rejects.toBe(reason);
  expect(run.timeouts()).toEqual([]);
  expect(run.signals).toHaveLength(1);
  expect(run.fixture.sourceExecute).toHaveBeenCalledOnce();
  expect(run.fixture.prepare).not.toHaveBeenCalled();
  expect(run.fixture.performed).not.toHaveBeenCalled();
});

test("new steering supersedes the timed-out selection before a provider retry or dispatch", async () => {
  const run = runWithStalledControls(1);
  await run.firstAttemptStarted;
  run.fixture.steering.append({ steerId: "change", text: "Report the prior result instead." });
  await vi.advanceTimersByTimeAsync(timeoutMs);
  await expect(run.result).resolves.toMatchObject({ output: "The request settled." });
  expect(run.signals).toHaveLength(1);
  expect(run.timeouts()).toEqual([]);
  expect(run.fixture.sourceExecute).toHaveBeenCalledOnce();
  expect(run.fixture.prepare).not.toHaveBeenCalled();
  expect(run.fixture.performed).not.toHaveBeenCalled();
});
