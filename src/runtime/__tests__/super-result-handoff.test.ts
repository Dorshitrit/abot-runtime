import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelGatewayClient } from "../ports.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { projectSemanticCompactionDependencyResults } from "../context/semantic-compaction/dependency-results.js";
import { createWorkerCapabilityBinding, EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA } from "../orchestration/worker-capabilities/index.js";
import { createRequestWorkerCapabilityPayloadAuthor } from "../request/worker-capability-payload.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { projectWorkerPayloadDependencyResults } from "../steps/worker-decision/payload-dependency-results.js";
import { runWorkerResultAuthor } from "../steps/worker-decision/result-author.js";
import { runPlannerDecision } from "../steps/planner-decision/run.js";
import { dependencyResultCompactionFixture, DEPENDENCY_BODY_MARKER, UNSELECTED_RESULT_MARKER } from "./support/dependency-result-compaction-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { DIGEST, FRESH, RAW_REPORT, resultHandoffFixture } from "./support/super-result-handoff-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test.each([false, true])("a settled Worker passes earlier compact evidence to the Planner and next Worker (restore=%s)", async restore => {
  const run = await resultHandoffFixture({ checkpoint: true, restore });
  expect(run.calls.map(call => call.modelStep)).toEqual(["planner.decision", "worker.decision"]);
  for (const input of run.calls) {
    const wire = JSON.stringify(input.messages);
    expect(wire).not.toContain(RAW_REPORT);
    expect(wire.split(DIGEST)).toHaveLength(2);
    expect(wire).toContain(FRESH);
    expect(wire).toContain(run.first.resultRef);
    expect(wire).toContain(run.second.resultRef);
    expect(run.counts.mock.calls.filter(([measured]) => measured.modelStep === input.modelStep).some(
      ([measured]) => JSON.stringify(measured.messages) === wire,
    )).toBe(true);
  }
  expect(run.ledger.current().state.results.find(row => row.resultRef === run.first.resultRef)?.summary).toContain(RAW_REPORT);
  expect(run.request.contextCompactionStore!.materializeSource(run.source.sourceRef, run.source.sourceFingerprint)).toEqual(run.source);
});

test.each(["planner.decision", "worker.decision"] as const)("a fresh %s compaction cannot reopen a previously compacted report", async recipient => {
  const run = await resultHandoffFixture({ checkpoint: true, pressure: recipient, restore: true });
  const compactCalls = run.calls.filter(input => input.modelStep?.startsWith("super.compact."));
  expect(compactCalls.length).toBeGreaterThan(0);
  const compactionWire = JSON.stringify(compactCalls.map(input => input.messages));
  expect(compactionWire).toContain(FRESH);
  expect(compactionWire).not.toContain(RAW_REPORT);
  const recipientInput = run.calls.find(input => input.modelStep === recipient)!;
  expect(JSON.stringify(recipientInput.messages)).not.toContain(RAW_REPORT);
  expect(JSON.stringify(recipientInput.messages)).toContain(FRESH);
  expect(run.ledger.current().state.results.find(row => row.resultRef === run.first.resultRef)?.summary).toContain(RAW_REPORT);
  expect(run.request.contextCompactionStore!.materializeSource(run.source.sourceRef, run.source.sourceFingerprint)).toEqual(run.source);
});

test("an earlier Worker report without a matching digest remains available to both recipients", async () => {
  const run = await resultHandoffFixture({ checkpoint: false, restore: true });
  expect(run.calls.map(call => call.modelStep)).toEqual(["planner.decision", "worker.decision"]);
  for (const input of run.calls) {
    const wire = JSON.stringify(input.messages);
    expect(wire).toContain(RAW_REPORT);
    expect(wire).not.toContain(DIGEST);
    expect(wire).toContain(FRESH);
  }
});

test("a newly assigned Planner admits its compacted direct-sibling result before any child has run", async () => {
  const f = await dependencyResultCompactionFixture({ retainWorkerReportBinding: true });
  await f.compact();
  await f.commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: f.call.callId,
    outcome: "completed", summary: FRESH });
  const sibling = f.ledger.current().state.results.at(-1)!;
  await f.commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "planner",
    objective: "Check both selected outcomes.", dependencyResultRefs: [f.selected.resultRef, sibling.resultRef] });
  const head = f.ledger.current();
  const call = head.state.calls.at(-1)!;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async () => ({ text: JSON.stringify({
    decision: { action: "return_result", result: "Selected outcomes checked." },
  }), meta: {} }));
  const request = deriveTestRequestExecutionScope(f.request, {
    runnerConfig: { ...f.request.runnerConfig, steps: { ...f.request.runnerConfig.steps, "planner.decision": { timeoutMs: 20_000 } } },
    modelGatewayClient: { ...f.request.modelGatewayClient, invoke }, contextCompactionStore: f.store,
  });
  await runPlannerDecision(request, { call, availableChildRoleIds: ["worker"], dependencyHead: head,
    toolResults: projectRequestToolResults({ ledger: f.ledger, head, modelStep: "planner.decision", callId: call.callId }) });
  expect(invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(["planner.decision"]);
  const wire = JSON.stringify(invoke.mock.calls[0]![0].messages);
  const digest = f.store.get(f.scopeId)!.sourceDigests.find(row => row.sourceRef === "dependency-result:" + f.selected.resultRef)!;
  expect(wire.split(digest.digest)).toHaveLength(2);
  expect(wire).not.toContain(DEPENDENCY_BODY_MARKER);
  expect(wire).not.toContain(UNSELECTED_RESULT_MARKER);
  expect(wire).toContain(FRESH);
  expect(call.childCallIds).toHaveLength(0);
});

test("after approval restore, Worker RAW result and payload authors receive compact and fresh evidence", async () => {
  const run = await resultHandoffFixture({ checkpoint: true, restore: true });
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async () => ({ text: "Verified the replacement.", meta: {} }));
  const request = deriveTestRequestExecutionScope(run.request, {
    modelGatewayClient: { ...run.request.modelGatewayClient, invoke },
    runnerConfig: { ...run.request.runnerConfig, steps: { ...run.request.runnerConfig.steps, "tool_payload.raw": { timeoutMs: 20_000 } } },
  });
  const ledger = run.ledger;
  const head = ledger.current();
  const call = head.state.calls.find(frame => frame.callId === head.state.activeCallId)!;
  const input = buildWorkerDecisionInput(request, {
    call, requestToolResults: projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "worker.decision" }),
    capabilitySource: { ledger, head, binding: Object.freeze({ requestId: request.requestId, ledger,
      callId: call.callId, invocationAttempt: call.activationCount, capabilities: Object.freeze([]) }) },
  });
  expect(await runWorkerResultAuthor(request, { source: input.resultAuthorSource, diagnostic: input.diagnostic }))
    .toBe("Verified the replacement.");

  const author = createRequestWorkerCapabilityPayloadAuthor(request, ["worker"], undefined, request.executionPolicy.authority);
  const descriptor = { capabilityId: "write_finding", summary: "Return the observed finding.", effect: "observation" as const,
    requiresPayloadAuthoringObjective: true as const, controls: EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA };
  const objective = "Record the verified replacement.";
  const selected = projectSemanticCompactionDependencyResults({ requestId: request.requestId, prompt: request.prompt, head, call,
    consumer: "tool_payload.raw", store: request.contextCompactionStore });
  const binding = createWorkerCapabilityBinding({
    requestId: request.requestId, context: request, call, ledger, dependencyResults: projectWorkerPayloadDependencyResults(selected),
    adapters: [{ descriptor, async execute(action) {
      expect(await author.author({
        call: action.call, executionId: action.executionId, assignmentProvenance: action.assignmentProvenance,
        authoringObjective: objective, descriptor, controls: action.controls, dependencyResults: action.dependencyResults,
        settledCapabilityResults: action.settledCapabilityResults,
        contract: { instructions: "Return the verified finding.", minBytes: 1, maxBytes: 512 },
      })).toEqual({ status: "authored", body: "Verified the replacement." });
      return { outcome: "succeeded", observedEffect: "observation", summary: "The finding was recorded.", failureOutcomeFingerprint: null };
    } }],
  });
  await binding.execute({ capabilityId: descriptor.capabilityId, intent: objective, authoringObjective: objective, controls: {} });
  expect(invoke.mock.calls.map(([provider]) => provider.modelStep)).toEqual(["worker.result", "tool_payload.raw"]);
  for (const [provider] of invoke.mock.calls) {
    const wire = JSON.stringify(provider.messages);
    expect(wire).not.toContain(RAW_REPORT);
    expect(wire.split(DIGEST)).toHaveLength(2);
    expect(wire).toContain(FRESH);
  }
});
