import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ModelGatewayClient } from "../ports.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { projectSemanticCompactionDependencyResults } from "../context/semantic-compaction/dependency-results.js";
import { createWorkerCapabilityBinding, EMPTY_WORKER_CAPABILITY_CONTROLS_SCHEMA } from "../orchestration/worker-capabilities/index.js";
import { createRequestWorkerCapabilityPayloadAuthor } from "../request/worker-capability-payload.js";
import { buildWorkerDecisionInput } from "../steps/worker-decision/input.js";
import { projectWorkerPayloadDependencyResults } from "../steps/worker-decision/payload-dependency-results.js";
import { runWorkerResultAuthor } from "../steps/worker-decision/result-author.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import { dependencyResultCompactionFixture, DEPENDENCY_BODY_MARKER, UNSELECTED_RESULT_MARKER } from "./support/dependency-result-compaction-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { DIGEST, FRESH, RAW_REPORT, resultHandoffFixture } from "./support/super-result-handoff-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test.each([false, true])("the Supervisor retains both Workers' assessments and the next Worker reuses the first digest (restore=%s)", async restore => {
  const run = await resultHandoffFixture({ checkpoint: true, restore });
  expect(run.calls.map(call => call.modelStep)).toEqual(["supervisor.decision", "worker.decision"]);
  for (const input of run.calls) {
    const wire = JSON.stringify(input.messages);
    expect(wire.includes(RAW_REPORT)).toBe(input.modelStep === "supervisor.decision");
    expect(wire.split(DIGEST)).toHaveLength(2);
    expect(wire).toContain(FRESH);
    expect(wire.includes("SECOND_WORKER_ASSESSMENT")).toBe(input.modelStep === "supervisor.decision");
    expect(wire).toContain(run.first.resultRef);
    expect(wire).toContain(run.second.resultRef);
    expect(run.counts.mock.calls.filter(([measured]) => measured.modelStep === input.modelStep).some(
      ([measured]) => JSON.stringify(measured.messages) === wire,
    )).toBe(true);
  }
  expect(run.ledger.current().state.results.find(row => row.resultRef === run.first.resultRef)?.summary).toContain(RAW_REPORT);
  expect(run.request.contextCompactionStore!.materializeSource(run.source.sourceRef, run.source.sourceFingerprint)).toEqual(run.source);
});

test("a fresh Worker compaction cannot reopen a previously compacted report", async () => {
  const recipient = "worker.decision";
  const run = await resultHandoffFixture({ checkpoint: true, pressure: true, restore: true });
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

test("both recipients retain original observations when the earlier report lacks a matching digest", async () => {
  const run = await resultHandoffFixture({ checkpoint: false, restore: true });
  expect(run.calls.map(call => call.modelStep)).toEqual(["supervisor.decision", "worker.decision"]);
  for (const input of run.calls) {
    const wire = JSON.stringify(input.messages);
    expect(wire.includes(RAW_REPORT)).toBe(input.modelStep === "supervisor.decision");
    expect(wire).toContain("Observed the selected source.");
    expect(wire).not.toContain(DIGEST);
    expect(wire).toContain(FRESH);
  }
});

test("a newly assigned Worker admits its compacted direct-sibling result before any tool has run", async () => {
  const f = await dependencyResultCompactionFixture({ retainWorkerReportBinding: true });
  await f.compact();
  await f.commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: f.call.callId,
    outcome: "completed", summary: FRESH });
  const sibling = f.ledger.current().state.results.at(-1)!;
  await f.commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker",
    objective: "Check both selected outcomes.", dependencyResultRefs: [f.selected.resultRef, sibling.resultRef] });
  const head = f.ledger.current();
  const call = head.state.calls.at(-1)!;
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async input =>
    workerFusedReply(input, { action: "return_result" }, "Selected outcomes checked."));
  const request = deriveTestRequestExecutionScope(f.request, {
    modelGatewayClient: { ...f.request.modelGatewayClient, invoke }, contextCompactionStore: f.store,
  });
  await runWorkerDecision(request, {
    call, requestToolResults: projectRequestToolResults({ ledger: f.ledger, head, modelStep: "worker.decision", callId: call.callId }),
    capabilitySource: { ledger: f.ledger, head, binding: Object.freeze({ requestId: request.requestId, ledger: f.ledger,
      callId: call.callId, invocationAttempt: call.activationCount, capabilities: Object.freeze([]) }) },
  });
  expect(invoke.mock.calls.map(([input]) => input.modelStep)).toEqual(["worker.decision"]);
  const wire = JSON.stringify(invoke.mock.calls[0]![0].messages);
  const digest = f.store.get(f.scopeId)!.sourceDigests.find(row => row.sourceRef === "dependency-result:" + f.selected.resultRef)!;
  expect(wire.split(digest.digest)).toHaveLength(2);
  expect(wire).not.toContain(DEPENDENCY_BODY_MARKER);
  expect(wire).not.toContain(UNSELECTED_RESULT_MARKER);
  expect(wire).toContain(FRESH);
  expect(head.state.capabilityExecutions.filter(row => row.callId === call.callId)).toEqual([]);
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
      return { outcome: "succeeded", summary: "The finding was recorded.", failureOutcomeFingerprint: null };
    } }],
  });
  await binding.execute({ capabilityId: descriptor.capabilityId, intent: objective, authoringObjective: objective, controls: {} });
  expect(invoke.mock.calls.map(([provider]) => provider.modelStep)).toEqual(["worker.result", "tool_payload.raw"]);
  for (const [provider] of invoke.mock.calls) {
    const wire = JSON.stringify(provider.messages);
    expect(wire).not.toContain(RAW_REPORT);
    expect(wire).not.toContain("producerObjective");
    expect(wire).not.toContain("SECOND_WORKER_ASSESSMENT");
    expect(wire.split(DIGEST)).toHaveLength(2);
    expect(wire).toContain(FRESH);
  }
});
