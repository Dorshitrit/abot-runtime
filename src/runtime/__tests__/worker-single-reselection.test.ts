import { afterEach, beforeEach, expect, test } from "vitest";
import { MODEL_STEPS } from "../../shared/model-steps.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createWorkerControlsFixture, STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

function observation(query: string) {
  return {
    capabilityId: STAGED_CAPABILITY.capabilityId,
    intent: "Inspect a collection.",
    operationObjective: "Read collection " + query + ".",
  };
}

const pair = { action: "invoke_capabilities", invocations: [observation("B"), observation("C")] };
const single = { action: "invoke_capability", ...observation("A") };
const blocker = { action: "return_failure", reason: "fixture_private_controls_diagnostic" };

function reply(decision: object) {
  return { text: JSON.stringify({ decision }), meta: {} };
}

test("reselection rejects a batch even from a provider that ignores the schema", async () => {
  const f = await createWorkerControlsFixture(undefined, undefined, 32_768);
  f.invoke
    .mockImplementationOnce(async input => workerFusedReply(input, single))
    .mockResolvedValueOnce(reply(blocker))
    .mockResolvedValueOnce(reply(pair))
    .mockImplementationOnce(async input => {
      expect(input.modelStep).toBe(MODEL_STEPS.WORKER_DECISION);
      expect(JSON.stringify(input.format)).not.toContain('"invoke_capabilities"');
      expect(f.ledger.current().state.capabilityExecutions).toEqual([]);
      return reply({ action: "return_failure", reason: "No independent operation is available." });
    });

  const result = await f.invokeWorker();
  expect(result.execution).toMatchObject({ outcome: "failed", summary: "No independent operation is available." });
  expect(f.invoke).toHaveBeenCalledTimes(4);
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.ledger.current().state.capabilityExecutions).toEqual([]);
});

test("only the reopened choice is limited, and execution restores ordinary batching", async () => {
  const f = await createWorkerControlsFixture(undefined, undefined, 32_768);
  f.invoke
    .mockImplementationOnce(async input => workerFusedReply(input, pair))
    .mockResolvedValueOnce(reply(blocker))
    .mockImplementationOnce(async input => {
      expect(input.modelStep).toBe(MODEL_STEPS.WORKER_DECISION);
      expect(JSON.stringify(input.messages)).not.toContain(blocker.reason);
      expect(JSON.stringify(input.format)).not.toContain('"invoke_capabilities"');
      expect(f.execute).not.toHaveBeenCalled();
      return reply(single);
    })
    .mockResolvedValueOnce(reply({ action: "invoke_capability", controls: { query: "A" } }))
    .mockImplementationOnce(async input => {
      expect(f.execute).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(input.messages)).not.toContain("capabilitySelectionRejection");
      return workerFusedReply(input, pair, "Collection A checked.", "Check the two remaining collections.");
    })
    .mockResolvedValueOnce(reply({
      action: "invoke_capabilities",
      invocations: {
        invocation_1: { controls: { query: "B" } },
        invocation_2: { controls: { query: "C" } },
      },
    }))
    .mockImplementationOnce(async input =>
      workerFusedReply(input, { action: "return_result" }, "All collections checked."));

  const result = await f.invokeWorker();
  expect(result.execution.outcome).toBe("completed");
  expect(f.invoke).toHaveBeenCalledTimes(7);
  expect(f.execute.mock.calls.map(([call]) => call.controls)).toEqual([
    { query: "A" }, { query: "B" }, { query: "C" },
  ]);
  expect(f.ledger.current().state.capabilityExecutions).toHaveLength(3);
});
