import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { dependencyResultSourceRef } from "../context/semantic-compaction/super-dependency-result-source.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { projectRoleCallDependencyResults } from "../orchestration/role-calls/index.js";
import { runRequestRunner } from "../request/runner.js";
import { runPlannerDecision } from "../steps/planner-decision/run.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { compactFact, EXCLUDED, plannerDependencyFixture, SOURCE_BODY } from "./support/planner-dependency-compaction-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";
import { createInvalidOutputRequest, readInvalidOutputCapsules, type InvalidOutputModelInput } from "./support/invalid-output-request.js";
import { createTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { supervisorFormatName, withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

const descriptor = {
  capabilityId: "inspect_source", summary: "Inspect the assigned source.", effect: "observation",
  catalogGroups: ["read"], controls: { type: "object", additionalProperties: false, properties: {}, required: [] },
} as const;
const workerCapabilityScope = { catalogGroupIds: ["read"] };
const reply = (decision: unknown) => ({ text: JSON.stringify({ decision }), meta: {} });
const facts = ["Instrument reading 3175-K.", "Reference sample 6042-Y."];

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("Planner Workers receive assigned upstream evidence once, alongside preceding plan items", async () => {
  const workers: InvalidOutputModelInput[] = [];
  const planners: InvalidOutputModelInput[] = [];
  const supervisors: InvalidOutputModelInput[] = [];
  let next = 0;
  const execute = vi.fn(async () => ({
    outcome: "succeeded" as const, observedEffect: "observation" as const,
    summary: "Source inspected.", content: facts[next++]!,
  }));
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async input => {
    if (input.modelStep === "supervisor.decision") {
      if (supervisorFormatName(input) === "supervisor_working_directory")
        return { text: JSON.stringify({ workingDirectory: "." }), meta: {} };
      supervisors.push(input);
      if (supervisors.length <= 2) return reply({
        action: "invoke_role", roleId: "worker", workerCapabilityScope,
        objective: supervisors.length === 1 ? "Inspect the instrument." : "Inspect the reference.",
        ...(supervisors.length === 1 ? { acknowledgement: "I will check the measurements." } : {}),
      });
      if (supervisors.length === 3) return reply({
        action: "invoke_role", roleId: "planner", objective: "Compare both measurements.",
      });
      return reply({ action: "respond" });
    }
    if (input.modelStep === "planner.decision") {
      planners.push(input);
      if (planners.length === 1) return reply({
        action: "invoke_role", roleId: "worker", plan: { summary: "Compare and verify.", items: [
          { workerCapabilityScope, title: "Compare", objective: "Compare the two readings." },
          { workerCapabilityScope, title: "Verify", objective: "Verify the comparison." },
        ] },
      });
      return reply({ action: "return_result", result: "Comparison complete." });
    }
    if (input.modelStep === "worker.decision") {
      workers.push(input);
      if (workers.length === 1 || workers.length === 3)
        return workerFusedReply(input, { action: "invoke_capability", capabilityId: descriptor.capabilityId, intent: "Inspect this source." });
      return workerFusedReply(input, { action: "return_result" }, "Assessment " + workers.length + " complete.");
    }
    if (input.modelStep === "capability.controls") return reply({ action: "invoke_capability", controls: {} });
    if (input.modelStep === "supervisor.response") return { text: "Done.", meta: {} };
    throw new Error("Unexpected step " + input.modelStep);
  }));
  const base = createInvalidOutputRequest(invoke);
  const request = createTestRequestExecutionScope({
    ...base,
    runnerConfig: { ...base.runnerConfig, steps: { ...base.runnerConfig.steps, "capability.controls": { timeoutMs: 20_000 } } },
    workerCapabilityProvider: { getDescriptors: () => [descriptor], getAdapters: () => [{ descriptor, execute }] },
  });
  const result = await runRequestRunner(request);
  expect(result.output).toBe("Done.");
  expect(execute).toHaveBeenCalledTimes(2);
  expect(planners).toHaveLength(2);
  expect(workers).toHaveLength(6);
  const children = readInvalidOutputCapsules(supervisors[2]!, "runtime_child_result");
  const assigned = readInvalidOutputCapsules(planners[0]!, "runtime_planner_assignment")[0]!.dependencyResults;
  for (const rows of [children, assigned]) {
    expect(rows).toHaveLength(2);
    for (const [i, row] of rows.entries()) {
      const report = JSON.parse(row.summary);
      expect(report.assessment.established).toBe("Assessment " + (i + 1) * 2 + " complete.");
      expect(report).not.toHaveProperty("evidence");
      expect(JSON.stringify(row.evidence)).toContain(facts[i]);
      expect(row.evidence.dependencyResults.every((entry: object) => !("receipt" in entry))).toBe(true);
    }
  }
  for (const [index, input] of workers.slice(4).entries()) {
    const assignment = readInvalidOutputCapsules(input, "runtime_worker_assignment")[0]!;
    const previous = readInvalidOutputCapsules(input, "runtime_request_tool_results_v1")
      .filter(packet => packet.source === "previous_worker");
    expect(previous.length).toBeGreaterThanOrEqual(2);
    const dependencies = [...previous.flatMap(packet => packet.dependencyResults), ...(assignment.dependencyResults ?? [])];
    expect(dependencies.map(row => row.resultRef))
      .toEqual(index === 0 ? ["result-1", "result-2"] : ["result-1", "result-2", "result-3"]);
    for (const [i, fact] of facts.entries()) {
      const packet = previous[i]!;
      const [producer] = packet.dependencyResults;
      expect(producer.producerCallId).toBe(assigned[i].producerCallId);
      expect(producer.summary).toEqual(assigned[i].summary);
      expect(producer.evidence).not.toHaveProperty("requestToolResults");
      expect(packet.results).toEqual(assigned[i].evidence.requestToolResults.results);
      expect(assignment.objective).not.toContain(fact);
      expect(JSON.stringify(input.messages).split(fact)).toHaveLength(2);
    }
  }
});

test("a Planner delegates its compacted inputs without reopening raw reports or importing another sibling", async () => {
  const f = await plannerDependencyFixture();
  await runPlannerDecision(f.request, f.options);
  const objective = "Verify the observations.";
  const open = { authority: "active_role", type: "open_child", callerCallId: f.call.callId, roleId: "worker", objective,
    plannerPlan: { mode: "declare", plan: { summary: objective, items: [{ title: "Verify", objective }] }, selectedItemIndexes: [0] },
  };
  const { ledger } = f;
  const denied = await ledger.apply({ expectedHead: ledger.current(), command: { ...open, dependencyResultRefs: [f.excluded.resultRef] } });
  expect(denied).toMatchObject({ ok: false, code: "child_dependency_invalid" });
  await commitDependencyCommand(ledger, { ...open, dependencyResultRefs: f.call.dependencyResultRefs });
  const head = ledger.current();
  const call = head.state.calls.at(-1)!;
  const before = f.invoke.mock.calls.length;
  await runWorkerDecision(f.request, {
    call, requestToolResults: projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" }),
    capabilitySource: { ledger, head, binding: Object.freeze({ requestId: f.request.requestId, ledger,
      callId: call.callId, invocationAttempt: call.activationCount, capabilities: Object.freeze([]) }) },
  });
  const calls = f.invoke.mock.calls.slice(before);
  expect(calls.map(([input]) => input.modelStep)).toEqual(["worker.decision"]);
  const messages = JSON.stringify(calls[0]![0].messages);
  expect(messages).not.toContain(EXCLUDED);
  expect(messages).not.toContain(SOURCE_BODY);
  for (const selected of f.selected.filter(item => item.outcome === "completed"))
    expect(messages.split(compactFact(dependencyResultSourceRef(selected.resultRef)))).toHaveLength(2);

  await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution", callId: call.callId,
    invocationAttempt: 1, capabilityId: "verify", declaredEffect: "observation", intent: objective, controlsJson: "{}" });
  const checkpoint = JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(ledger)));
  const restore = () => restoreRoleCallLedgerCheckpoint(checkpoint, { requestId: f.request.requestId, policy: head.policy });
  const resumed = restore();
  await commitDependencyCommand(resumed, { authority: "runtime", type: "settle_capability_execution", callId: call.callId,
    executionId: resumed.current().state.capabilityExecutions.at(-1)!.executionId,
    outcome: "succeeded", observedEffect: "observation", summary: "Checked the assessment.",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "verify", content: "Measurements verified.", producedNewInformation: true } } });
  const restored = resumed.current();
  expect(projectRoleCallDependencyResults(restored, restored.state.calls.at(-1)!).map(row => row.resultRef))
    .toEqual(f.call.dependencyResultRefs);
  checkpoint.state.calls.at(-1).dependencyResultRefs.push(f.excluded.resultRef);
  expect(restore).toThrow();
});
