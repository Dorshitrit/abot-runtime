import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { readInvalidOutputCapsules as capsules } from "./support/invalid-output-request.js";
import { createTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { stagedSuperFixture } from "./support/super-staged-compaction-fixture.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { STAGED_CAPABILITY } from "./support/worker-controls-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const output = "Complete observation from a settled operation. ".repeat(20).trimEnd();
const separate = "A different summary of the same operation. ".repeat(10).trimEnd();
const answer = "The comparison is complete.";
const decision = (value: unknown) => ({ text: JSON.stringify({ decision: value }), meta: {} });

async function completedPlan(summary?: string) {
  const { request: base, invoke } = stagedSuperFixture(true);
  const workerCapabilityScope = { catalogGroupIds: ["read"] };
  const items = ["First", "Second"].map(title => ({
    title, objective: "Inspect the " + title + " source.", workerCapabilityScope,
  }));
  let turns = 0;
  const execute = vi.fn(async () => ({
    outcome: "succeeded" as const,
    exactResult: {
      kind: "registered_tool_execution_result_v1" as const, authority: "registered_plugin" as const, status: "executed" as const,
      result: { tool: "fixture_search", ok: true, producedNewInformation: true,
        content: turns < 5 ? output : "Additional evidence.", ...(summary && turns === 1 ? { summary } : {}) },
    },
  }));
  invoke.mockImplementation(withSupervisorPreparation(async input => {
    if (input.modelStep === "supervisor.decision") {
      if (!turns) return decision({ action: "create_plan", plan: { summary: base.prompt, items } });
      if (turns === 4) return decision({ action: "invoke_role", roleId: "worker",
        objective: "Check a third source against the results.", workerCapabilityScope });
      return decision({ action: "respond" });
    }
    if (input.modelStep === "worker.decision") {
      if (++turns % 2 === 0) return workerFusedReply(input, { action: "return_result" }, "Inspected the source.");
      return workerFusedReply(input, { action: "invoke_capability", capabilityId: STAGED_CAPABILITY.capabilityId,
        intent: "Read the source.", operationObjective: "Collect evidence." });
    }
    if (input.modelStep === "capability.controls")
      return decision({ action: "invoke_capability", controls: { query: "source-" + turns } });
    if (input.modelStep === "supervisor.response") return { text: answer, meta: {} };
    throw new Error("Unexpected model step " + input.modelStep);
  }));
  const request = createTestRequestExecutionScope({
    ...base,
    workerCapabilityProvider: {
      getDescriptors: () => [STAGED_CAPABILITY],
      getAdapters: () => [{ descriptor: STAGED_CAPABILITY, execute }],
    },
  }, { executionPolicy: base.executionPolicy });
  expect((await runRequestRunner(request)).output).toBe(answer);
  expect(execute).toHaveBeenCalledTimes(3);
  const calls = invoke.mock.calls.map(([input]) => input);
  const counts = vi.mocked(base.modelGatewayClient.countInputTokens!).mock.calls.map(([input]) => input);
  const workers = calls.filter(input => input.modelStep === "worker.decision");
  const controls = calls.filter(input => input.modelStep === "capability.controls");
  return { workers, controls, counts };
}

test.each([undefined, separate])("full Worker reports share only identical receipt text (case %#)", async summary => {
  const { workers, controls, counts } = await completedPlan(summary);
  // The second planned Worker has no request-wide receipts. Its only copy must stay intact.
  expect(JSON.stringify(workers[2]!.messages).split(output)).toHaveLength(2);
  for (const input of [workers[4]!, controls[2]!, workers[5]!]) {
    expect(counts.some(count => count.modelStep === input.modelStep && count.messages === input.messages)).toBe(true);
    const packets = capsules(input, "runtime_request_tool_results_v1");
    const current = packets.find(p => !p.source);
    const observations = input.modelStep === "worker.decision"
      ? packets.filter(p => p.source === "previous_worker")
      : capsules(input, "runtime_worker_assignment")[0]!.dependencyResults.map(
        (row: Record<string, any>) => row.evidence.requestToolResults,
      );
    expect(observations).toHaveLength(2);
    // Identical text from two separate executions must retain two independent targets.
    expect(JSON.stringify(input.messages).split(output)).toHaveLength(3);
    for (const [index, packet] of observations.entries()) {
      const row = packet.results[0];
      const receipt = current!.results[index];
      expect(row.executionId).toBe(receipt.executionId);
      expect(receipt.callId).toBe(row.callId);
      const body = row.adapterResult.result;
      if (summary && !index) {
        expect(receipt.summary).toBe(summary);
        expect(body.content).toBe(output);
        expect(body.contentReference).toBeUndefined();
        continue;
      }
      expect(receipt.summary).toBe(output);
      expect(body.content).toBeUndefined();
      expect(body.contentReference).toEqual({
        kind: "runtime_request_tool_results_v1", executionId: row.executionId, field: "results[].summary",
      });
    }
  }
});
