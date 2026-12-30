import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { MODEL_STEP_TIMED_OUT_EVENT } from "../model/model-step-timeout-event.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import {
  createWorkerControlsFixture, STAGED_CAPABILITY,
} from "./support/worker-controls-fixture.js";

beforeEach(() => {
  vi.useFakeTimers();
  configureDebugLogger({ enabled: false });
});
afterEach(() => {
  resetDebugLoggerConfig();
  vi.useRealTimers();
});

type Reply = "timeout" | "invalid" | "valid";
const controls = { query: "assigned query", maxItems: 5 };
const selection = {
  action: "invoke_capability",
  capabilityId: STAGED_CAPABILITY.capabilityId,
  intent: "Observe the requested items.",
  operationObjective: "Return up to five items matching the assigned query.",
};

async function runStagedWorker(replies: readonly Reply[]) {
  const fixture = await createWorkerControlsFixture();
  const signals: AbortSignal[] = [];
  fixture.invoke.mockImplementation(async (input) => {
    if (input.modelStep === "worker.decision") {
      const next = fixture.execute.mock.calls.length ? { action: "return_result" } : selection;
      return workerFusedReply(input, next);
    }
    if (input.modelStep === "worker.result") return { text: "Observation complete.", meta: {} };
    expect(input.modelStep).toBe("capability.controls");
    const reply = replies[signals.length];
    const signal = input.abortSignal;
    if (!signal || !reply) throw new Error("Unexpected controls attempt");
    signals.push(signal);
    if (reply === "timeout") {
      return new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (reply === "invalid") return { text: "invalid JSON", meta: {} };
    return { text: JSON.stringify({ decision: { action: "invoke_capability", controls } }), meta: {} };
  });
  const pending = fixture.invokeWorker();
  await vi.runAllTimersAsync();
  const result = await pending;
  const timeouts = vi.mocked(fixture.request.onEvent).mock.calls
    .filter(([name]) => name === MODEL_STEP_TIMED_OUT_EVENT)
    .map(([, data]) => data);
  return { ...fixture, result, signals, timeouts };
}

test("a Worker prepares the selected controls again on a fresh deadline and executes once", async () => {
  const f = await runStagedWorker(["timeout", "valid"]);
  expect(f.signals).toHaveLength(2);
  expect(f.signals[0]?.aborted).toBe(true);
  expect(f.signals[1]?.aborted).toBe(false);
  expect(f.timeouts).toMatchObject([{
    modelStep: "capability.controls", retryScheduled: true, issueId: f.signals[0]!.reason.issueId,
  }]);
  expect(f.execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ controls }));
  expect(f.result.execution).toMatchObject({ outcome: "completed" });
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(1);
});

test.each([
  { scenario: "two expired attempts", replies: ["timeout", "timeout"] },
  { scenario: "a timeout during schema repair", replies: ["timeout", "invalid", "timeout"] },
] satisfies { scenario: string; replies: Reply[] }[])(
  "a Worker returns $scenario to the caller with no tool execution", async ({ replies }) => {
    const f = await runStagedWorker(replies);
    expect(f.signals).toHaveLength(replies.length);
    expect(f.timeouts).toMatchObject([
      { retryScheduled: true, issueId: f.signals[0]!.reason.issueId },
      { issueId: f.signals.at(-1)!.reason.issueId },
    ]);
    expect(f.timeouts[1]).not.toHaveProperty("retryScheduled");
    expect(f.timeouts[1]!.invocationId).not.toBe(f.timeouts[0]!.invocationId);
    expect(f.result.execution).toMatchObject({ outcome: "failed" });
    expect(JSON.parse(f.result.execution.summary)).toMatchObject({
      modelStep: "capability.controls", reason: "worker_decision_timeout",
      validationStage: "model_step_timeout", parentCallId: "call-1",
    });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.ledger.current().state.capabilityExecutions).toEqual([]);
  },
);
