import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelGatewayClient } from "../ports.js";
import type { WorkerCapabilityAdapter, WorkerCapabilityPreparedExecution } from "../orchestration/worker-capabilities/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { dependencyResultCompactionFixture, DEPENDENCY_BODY_MARKER } from "./support/dependency-result-compaction-fixture.js";
import { createInvalidOutputRequest, readInvalidOutputCapsules, type InvalidOutputModelInput } from "./support/invalid-output-request.js";
import { createTestRequestExecutionScope, deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { withSupervisorPreparation } from "./support/supervisor-model-phases.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import { actionFingerprint } from "./support/request-approval-runner-fixture.js";

const assessments = ["Source assessed [source-043].", "Comparison recorded [comparison-718].", "Review complete [review-603]."] as const;
const sourceReadings = ["The measured source value is 31.75.", "The comparison sample was collected at 07:12 UTC."] as const;
const descriptor = {
  capabilityId: "inspect_source", summary: "Read one assigned source.", effect: "observation",
  catalogGroups: ["read"], controls: { type: "object", additionalProperties: false, properties: {}, required: [] },
} as const;
const workerScope = { catalogGroupIds: ["read"] };
const reply = (decision: unknown) => ({ text: JSON.stringify({ decision }), meta: {} });

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

/** Exercise the sibling selection, producer handoff and consumer input through the request runner. */
function createWorkerChain(secondWorkerReads: boolean, approvalWrite?: WorkerCapabilityAdapter<unknown>) {
  const workerInputs: InvalidOutputModelInput[][] = [[], [], []];
  const supervisorInputs: InvalidOutputModelInput[] = [];
  let nextReading = 0;
  const execute = vi.fn(async () => ({
    outcome: "succeeded" as const, summary: "Assigned source read.",
    content: sourceReadings[nextReading++]!,
  }));
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(withSupervisorPreparation(async (input) => {
    if (input.modelStep === "supervisor.decision") {
      const children = readInvalidOutputCapsules(input, "runtime_child_result");
      supervisorInputs.push(input);
      if (!children.length) return reply({
        action: "create_plan", acknowledgement: "I will check the sources and summarize the findings.",
        plan: { summary: "Check sources in sequence.", items: [
          { workerCapabilityScope: workerScope, title: "Read", objective: "Read and assess the initial source." },
          { workerCapabilityScope: workerScope, title: "Compare", objective: "Assess the prior result and report a comparison." },
          { workerCapabilityScope: approvalWrite ? { catalogGroupIds: ["write"] } : workerScope, title: "Review", objective: "Review the selected results together." },
        ] },
      });
      expect(children).toHaveLength(3);
      return reply({ action: "respond" });
    }
    if (input.modelStep === "worker.decision") {
      const assignment = readInvalidOutputCapsules(input, "runtime_worker_assignment")[0]!;
      const worker = ["call-2", "call-3", "call-4"].indexOf(String(assignment.callId));
      const inputs = workerInputs[worker]!;
      inputs.push(input);
      if (worker === 2 && approvalWrite && inputs.length === 1)
        return workerFusedReply(input, { action: "invoke_capability", capabilityId: approvalWrite.descriptor.capabilityId, intent: "Record the reviewed result." });
      if (inputs.length === 1 && (worker === 0 || (secondWorkerReads && worker === 1)))
        return workerFusedReply(input, { action: "invoke_capability", capabilityId: descriptor.capabilityId, intent: "Read the assigned source." });
      return workerFusedReply(input, { action: "return_result" }, assessments[worker]!);
    }
    if (input.modelStep === "capability.controls") return reply({ action: "invoke_capability", controls: {} });
    if (input.modelStep === "supervisor.response") return { text: "Checks complete.", meta: {} };
    throw new Error(`Unexpected model step: ${input.modelStep}`);
  }));
  const base = createInvalidOutputRequest(invoke);
  const adapters = [{ descriptor, execute }, ...(approvalWrite ? [approvalWrite] : [])];
  function makeRequest() {
    return createTestRequestExecutionScope({
      ...base, contextCompactionStore: undefined,
      runnerConfig: { ...base.runnerConfig, steps: { ...base.runnerConfig.steps, "capability.controls": { timeoutMs: 20_000 } } },
      workerCapabilityProvider: { getDescriptors: () => adapters.map(adapter => adapter.descriptor), getAdapters: () => adapters },
      ...(approvalWrite ? { toolPermissionMode: "ask", approvalGate: { resolve: async () => ({ kind: "awaiting_approval" as const }) } } : {}),
    });
  }
  return { makeRequest, execute, workerInputs, supervisorInputs };
}

async function collectWorkerChain(secondWorkerReads: boolean) {
  const { makeRequest, execute, workerInputs, supervisorInputs } = createWorkerChain(secondWorkerReads);
  await expect(runRequestRunner(makeRequest())).resolves.toEqual({
    output: "Checks complete.", executionReceipt: expect.any(Object),
    finalObservation: { observationContent: expect.any(String) },
  });
  expect(execute).toHaveBeenCalledTimes(secondWorkerReads ? 2 : 1);
  expect(supervisorInputs).toHaveLength(2);
  expect(workerInputs.map(inputs => inputs.length)).toEqual([2, secondWorkerReads ? 2 : 1, 1]);
  return { thirdWorker: workerInputs[2]![0]!, supervisor: supervisorInputs.at(-1)! };
}

function expectVisibleOnce(input: InvalidOutputModelInput, text: string) {
  expect(JSON.stringify(input.messages).split(text).length - 1, text).toBe(1);
}

test("a no-tool Worker hands on findings without copying its selected ancestor's assessment into the next Worker", async () => {
  const { thirdWorker, supervisor } = await collectWorkerChain(false);
  const children = readInvalidOutputCapsules(supervisor, "runtime_child_result");
  expect(children.map(child => child.resultRef)).toEqual(["result-1", "result-2", "result-3"]);
  const first = JSON.parse(children[0]!.summary);
  const second = JSON.parse(children[1]!.summary);
  expect(first.executionOutcomes).toContainEqual(expect.objectContaining({ executionId: "capability-execution-1", outcome: "succeeded" }));
  expect(second.executionOutcomes).toEqual([]);
  expect(JSON.stringify(second)).toContain(assessments[1]);
  expectVisibleOnce(thirdWorker, sourceReadings[0]);
  expectVisibleOnce(supervisor, sourceReadings[0]);
  expect(JSON.stringify(thirdWorker.messages)).not.toContain(assessments[0]);
  expectVisibleOnce(supervisor, assessments[0]);
  expectVisibleOnce(thirdWorker, assessments[1]!);
  expect(JSON.stringify(second)).not.toContain(assessments[0]);
});

test("a Worker and its Supervisor each receive a directly selected shared report once alongside the second Worker's own receipt", async () => {
  const { thirdWorker, supervisor } = await collectWorkerChain(true);
  const children = readInvalidOutputCapsules(supervisor, "runtime_child_result");
  const second = JSON.parse(children[1]!.summary);
  expect(second.executionOutcomes).toContainEqual(expect.objectContaining({
    executionId: "capability-execution-2", callId: "call-3", outcome: "succeeded"
  }));
  for (const input of [supervisor, thirdWorker]) {
    for (const reading of sourceReadings) expectVisibleOnce(input, reading);
  }
  expectVisibleOnce(supervisor, assessments[0]!);
  expectVisibleOnce(supervisor, assessments[1]!);
  expectVisibleOnce(supervisor, assessments[2]!);
  expect(JSON.stringify(thirdWorker.messages)).not.toContain(assessments[0]);
  expect(JSON.stringify(thirdWorker.messages)).not.toContain(assessments[1]);
});

test("a Worker returning a compacted ancestor preserves its admitted digest and never restores omitted source bytes", async () => {
  const fixture = await dependencyResultCompactionFixture();
  await fixture.compact();
  const sourceRef = `dependency-result:${fixture.selected.resultRef}`;
  const source = fixture.store.get(fixture.scopeId)!.sourceDigests.find(digest => digest.sourceRef === sourceRef)!;
  expect(fixture.selected.summary).toContain(DEPENDENCY_BODY_MARKER);
  const request = deriveTestRequestExecutionScope(fixture.request, { contextCompactionStore: fixture.store });
  const result = await runWorkerDecision(request, fixture.decisionOptions);
  expect(result.action).toBe("return_result");
  if (result.action !== "return_result") throw new Error("Expected the dependent Worker to return its report.");
  const input = fixture.invoke.mock.calls.at(-1)![0];
  expectVisibleOnce(input, source.digest);
  expect(JSON.stringify(input.messages)).not.toContain(DEPENDENCY_BODY_MARKER);
  expect(result.result).toContain(source.digest);
  expect(result.result).not.toContain(DEPENDENCY_BODY_MARKER);
});

test("durable approval restores a no-tool sibling's report lineage before executing the following Worker's single write", async () => {
  const writes: string[] = [];
  const approvalId = "approve-reviewed-result";
  const snapshot = { target: "reviewed-result" };
  const writeDescriptor = { ...descriptor, capabilityId: "record_review", summary: "Record the reviewed result.", effect: "mutation", catalogGroups: ["write"] } as const;
  function prepared(): WorkerCapabilityPreparedExecution {
    let approved = false;
    return {
      actionFingerprint, acceptedControls: {}, snapshot,
      approvalRequest: { approvalId, requestId: "invalid-output-child-request", call: { tool: writeDescriptor.capabilityId, params: snapshot } },
      applyApprovalDecision(decision) { approved = decision.decision.approved; },
      async execute(id) {
        expect(approved).toBe(true);
        writes.push(id);
        return { outcome: "succeeded", summary: "Recorded the reviewed result." };
      },
    };
  }
  const restore = vi.fn(async (_input: unknown, saved: unknown) => {
    expect(saved).toEqual(snapshot);
    return prepared();
  });
  const fixture = createWorkerChain(false, {
    descriptor: writeDescriptor, prepare: async () => prepared(), restore,
    execute: async () => { throw new Error("Unexpected unprepared write"); },
  });
  const waiting = await runRequestRunner(fixture.makeRequest(), { durableApproval: true });
  if (waiting.kind !== "awaiting_approval") throw new Error("Expected the third Worker to park for approval.");
  const continuation = JSON.parse(JSON.stringify(waiting.continuation));
  expect(continuation.preparedGroup.callId).toBe("call-4");
  expect(continuation.callers).toMatchObject([{
    callerCall: { callId: "call-1", roleId: "supervisor" },
    childCallId: "call-4", planItemIds: ["plan-call-1-item-3"],
  }]);
  expect(continuation.ledger.state.results[1]).toMatchObject({
    resultRef: "result-2", producerCallId: "call-3", workerReportBinding: { dependencies: [
      expect.objectContaining({ resultRef: "result-1", producerCallId: "call-2" }),
    ] },
  });
  expect(continuation.ledger.state.results[1].summary).not.toContain(sourceReadings[0]);
  expect(writes).toEqual([]);
  const decisions = [{ approvalId, actionFingerprint, decision: { approved: true } }];
  const stale = JSON.parse(JSON.stringify(continuation));
  stale.ledger.state.results[0].summary += "STALE_SOURCE_BYTES";
  await expect(runRequestRunner(fixture.makeRequest(), { durableApproval: true, continuation: stale, decisions })).rejects.toThrow();
  expect(writes).toEqual([]);
  expect(restore).not.toHaveBeenCalled();
  await expect(runRequestRunner(fixture.makeRequest(), { durableApproval: true, continuation, decisions })).resolves.toMatchObject({
    kind: "completed", result: { output: "Checks complete." },
  });
  expect(writes).toEqual(["capability-execution-2"]);
  expect(restore).toHaveBeenCalledOnce();
  expect(fixture.execute).toHaveBeenCalledOnce();
  const worker = fixture.workerInputs[2]!.at(-1)!;
  const supervisor = fixture.supervisorInputs.at(-1)!;
  expect(JSON.stringify(worker.messages)).not.toContain(assessments[0]);
  expectVisibleOnce(supervisor, assessments[0]);
  for (const input of [worker, supervisor]) {
    expectVisibleOnce(input, sourceReadings[0]);
    expectVisibleOnce(input, assessments[1]);
    expect(JSON.stringify(input.messages)).not.toContain("STALE_SOURCE_BYTES");
  }
});
