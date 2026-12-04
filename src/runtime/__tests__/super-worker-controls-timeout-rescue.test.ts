import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import {
  createWorkerControlsFusionFixture, FUSION_CAPABILITY,
} from "./support/worker-controls-fusion-fixture.js";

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
  capabilityId: FUSION_CAPABILITY.capabilityId,
  intent: "Observe the requested items.",
};

async function runStagedWorker(replies: readonly Reply[]) {
  const fixture = await createWorkerControlsFusionFixture([
    { ...FUSION_CAPABILITY, controlsRefinement: undefined },
  ]);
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
  return { ...fixture, result, signals };
}

test("a Worker prepares the selected controls again on a fresh deadline and executes once", async () => {
  const f = await runStagedWorker(["timeout", "valid"]);
  expect(f.signals).toHaveLength(2);
  expect(f.signals[0]?.aborted).toBe(true);
  expect(f.signals[1]?.aborted).toBe(false);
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
    expect(f.result.execution).toMatchObject({ outcome: "failed" });
    expect(JSON.parse(f.result.execution.summary)).toMatchObject({
      modelStep: "capability.controls", reason: "worker_decision_timeout",
      validationStage: "model_step_timeout", parentCallId: "call-1",
    });
    expect(f.execute).not.toHaveBeenCalled();
    expect(f.ledger.current().state.capabilityExecutions).toEqual([]);
  },
);
