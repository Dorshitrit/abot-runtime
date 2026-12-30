import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { captureRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import {
  createRoleCallLedger, type RoleCallLedger,
} from "../orchestration/role-calls/index.js";
import {
  issueWorkerReportBinding, workerReportContainsCheckpointDigest, workerReportContainsObservation,
  workerReportDisplaysCheckpointDigest, workerReportSummaryFingerprint,
} from "../orchestration/role-calls/worker-report-binding.js";
import { projectCanonicalRequestToolResult } from "../context/canonical-capability-result.js";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { SEMANTIC_COMPACTION_EVIDENCE_SCOPE } from "../context/semantic-compaction/evidence-scope.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const requestId = "worker-report-binding-test";
const policy = createRequestRoleCallPolicy(resolveRequestExecutionPolicy("supervisor-worker-v1"));

function report(callId: string, dependencyResults: readonly unknown[]) {
  return JSON.stringify({ kind: "runtime_worker_execution_report_v1", callId, parentCallId: "call-1",
    invocationAttempt: 1, evidence: { dependencyResults } });
}

async function openWorker(ledger: RoleCallLedger, dependencyResultRefs: readonly string[]) {
  const head = await commitDependencyCommand(ledger, { authority: "active_role", type: "open_child",
    callerCallId: "call-1", roleId: "worker", objective: "Inspect selected results.", dependencyResultRefs });
  return head.state.activeCallId!;
}

function childReturn(childCallId: string, summary: string) {
  return { authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId,
    outcome: "completed", summary } as const;
}

async function selectedOpaqueResult() {
  const ledger = createRoleCallLedger({ requestId, policy });
  await commitDependencyCommand(ledger, { authority: "runtime", type: "create_root" });
  const producer = await openWorker(ledger, []);
  // Identical bytes may come from the model. Only the assembler has an issued binding.
  const summary = report(producer, []);
  expect(issueWorkerReportBinding(summary, requestId)).toBeUndefined();
  const faked = { kind: "worker_report_dependencies_v1", summaryFingerprint: workerReportSummaryFingerprint(summary), dependencies: [] };
  const command = childReturn(producer, summary);
  expect((await ledger.apply({ expectedHead: ledger.current(), command: { ...command, workerReportBinding: faked } })).ok).toBe(false);
  const head = await commitDependencyCommand(ledger, command);
  const result = head.state.results.at(-1)!;
  expect(result.workerReportBinding).toBeUndefined();
  const row = { resultRef: result.resultRef, producerCallId: producer,
    summaryReference: { kind: "worker_result_summary", resultRef: result.resultRef, producerCallId: producer,
      summaryFingerprint: workerReportSummaryFingerprint(summary) } };
  return { ledger, row };
}

test("restored ledger validates report pointers before continuing a parked capability", async () => {
  const { ledger, row } = await selectedOpaqueResult();
  const call = await openWorker(ledger, [row.resultRef]);
  const summary = report(call, [row]);
  const binding = issueWorkerReportBinding(summary, requestId);
  expect(binding?.dependencies).toHaveLength(1);
  const command = childReturn(call, summary);
  for (const unissued of [structuredClone(binding), issueWorkerReportBinding(summary, "other-request")])
    expect((await ledger.apply({ expectedHead: ledger.current(), command: { ...command, workerReportBinding: unissued } })).ok).toBe(false);
  await commitDependencyCommand(ledger, { ...command, workerReportBinding: binding });
  const pending = await openWorker(ledger, ["result-2"]);
  await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution",
    callId: pending, invocationAttempt: 1, capabilityId: "source.write", declaredEffect: "mutation",
    intent: "Write once if approved.", controlsJson: "{}", actionFingerprint: workerReportSummaryFingerprint("write") });
  const checkpoint = captureRoleCallLedgerCheckpoint(ledger);
  const restored = createRoleCallLedger({ requestId, policy, checkpoint: structuredClone(checkpoint) });
  expect(restored.current().state.results[1]?.workerReportBinding).toEqual(binding);
  expect(restored.current().state.capabilityExecutions.map(execution => execution.status)).toEqual(["running"]);
  const settlement = { authority: "runtime", type: "settle_capability_execution", callId: pending,
    executionId: "capability-execution-1", outcome: "succeeded", summary: "Approved write settled.",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { ok: true, tool: "source.write", content: "Approved write settled.", progress: true, producedNewInformation: true } } };
  await commitDependencyCommand(restored, settlement);
  expect((await restored.apply({ expectedHead: restored.current(), command: settlement })).ok).toBe(false);
  expect(restored.current().state.capabilityExecutions.map(execution => execution.status)).toEqual(["settled"]);
  expect(restored.current().state.results[1]?.workerReportBinding).toEqual(binding);
  const tampered = { ...checkpoint, state: { ...checkpoint.state, results: checkpoint.state.results.map((result, i) =>
    i === 0 ? { ...result, summary: "different result bytes" } : result) } };
  expect(() => createRoleCallLedger({ requestId, policy, checkpoint: tampered })).toThrow("role_call_checkpoint_state_invalid");
});

test("inherited full-body pointers must have been admitted by that particular dependency", async () => {
  const { ledger, row } = await selectedOpaqueResult();
  const second = await openWorker(ledger, [row.resultRef]);
  const compacted = report(second, [{ resultRef: row.resultRef, producerCallId: row.producerCallId,
    summary: "Partial evidence only.", summaryProjection: { kind: "semantic_checkpoint" } }]);
  await commitDependencyCommand(ledger, { ...childReturn(second, compacted), workerReportBinding: issueWorkerReportBinding(compacted, requestId) });
  const third = await openWorker(ledger, ["result-2"]);
  const widening = report(third, [{ resultRef: "result-2", producerCallId: second, inheritedReportEvidence: [row] }]);
  const before = ledger.current();
  const result = await ledger.apply({ expectedHead: before,
    command: { ...childReturn(third, widening), workerReportBinding: issueWorkerReportBinding(widening, requestId) } });
  expect(result.ok).toBe(false);
  expect(ledger.current()).toBe(before);
});

async function openWorkerWithSettledObservation() {
  const ledger = createRoleCallLedger({ requestId, policy });
  await commitDependencyCommand(ledger, { authority: "runtime", type: "create_root" });
  const producer = await openWorker(ledger, []);
  await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution",
    callId: producer, invocationAttempt: 1, capabilityId: "source.read", declaredEffect: "observation",
    intent: "Read a source.", controlsJson: "{}", actionFingerprint: workerReportSummaryFingerprint("read") });
  const output = "Exact observation";
  const head = await commitDependencyCommand(ledger, { authority: "runtime", type: "settle_capability_execution",
    callId: producer, executionId: "capability-execution-1", outcome: "succeeded",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin",
      status: "executed", result: { ok: true, tool: "source.read", content: output, progress: true, producedNewInformation: true } } });
  const row = projectCanonicalRequestToolResult(head, head.state.capabilityExecutions[0]!);
  return { ledger, head, producer, row };
}

test("only an exact admitted own observation matches across ledger capture and restore", async () => {
  const { ledger, head, producer, row } = await openWorkerWithSettledObservation();
  const summary = JSON.stringify({ kind: "runtime_worker_execution_report_v1", callId: producer, parentCallId: "call-1",
    invocationAttempt: head.state.calls.find(call => call.callId === producer)!.activationCount,
    sourceRevision: head.revision, evidence: { dependencyResults: [],
      requestToolResults: { kind: "runtime_request_tool_results_v1", authority: "reference_data",
        sourceRevision: head.revision, results: [row] } } });
  const binding = issueWorkerReportBinding(summary, requestId);
  expect(binding?.dependencies).toEqual([]);
  await commitDependencyCommand(ledger, { ...childReturn(producer, summary), workerReportBinding: binding });
  const pending = await openWorker(ledger, ["result-1"]);
  await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution",
    callId: pending, invocationAttempt: 1, capabilityId: "source.write", declaredEffect: "mutation",
    intent: "Wait for approval.", controlsJson: "{}", actionFingerprint: workerReportSummaryFingerprint("write") });
  const checkpoint = structuredClone(captureRoleCallLedgerCheckpoint(ledger));
  const restored = createRoleCallLedger({ requestId, policy, checkpoint });
  for (const active of [ledger, restored]) {
    const result = active.current().state.results[0]!;
    expect(workerReportContainsObservation(result, row)).toBe(true);
    expect(workerReportContainsObservation(result, { ...row, assessment: { content: "Almost the same" } })).toBe(false);
    expect(workerReportContainsObservation(result, { ...row, outcome: "failed" })).toBe(false);
    expect(workerReportContainsObservation(result, { ...row, summaryProjection: "superseded_target_evidence" })).toBe(false);
    expect(workerReportContainsObservation({ ...result, workerReportBinding: undefined }, row)).toBe(false);
    expect(workerReportContainsObservation(structuredClone(result), row)).toBe(false);
  }
});

test.each([true, false])("checkpoint digest authority survives restore only for an issued report (issued=%s)", async issued => {
  const { ledger, head, producer, row } = await openWorkerWithSettledObservation();
  const { sourceRef, sourceFingerprint } = createCapabilityResultCompactionSource(row);
  const digest = { sourceRef, sourceFingerprint, digest: "Partial findings recorded at compaction." };
  const identity = { kind: "runtime_semantic_compaction_checkpoint_v2", roleId: "worker", callId: producer,
    scopeId: `worker:${producer}:request-tool-results`, evidenceScope: SEMANTIC_COMPACTION_EVIDENCE_SCOPE };
  const covered = { ...digest, sourceRef: "another-execution" };
  const semanticCheckpoint = { ...identity, checkpointSourceRevision: head.revision, coveredSources: [digest, covered],
    coveredResults: [{ executionId: row.executionId, callId: producer, sourceFingerprint }] };
  const makeSummary = (checkpoint: typeof semanticCheckpoint) => JSON.stringify({
    kind: "runtime_worker_execution_report_v1", callId: producer, parentCallId: "call-1",
    invocationAttempt: head.state.calls.find(call => call.callId === producer)!.activationCount, sourceRevision: head.revision,
    evidence: { dependencyResults: [], requestToolResults: { kind: "runtime_request_tool_results_v1", authority: "reference_data",
      sourceRevision: head.revision, results: [], semanticCheckpoint: checkpoint } } });
  expect(issueWorkerReportBinding(makeSummary({ ...semanticCheckpoint, coveredSources: [covered] }), requestId)).toBeUndefined();
  const summary = makeSummary(semanticCheckpoint);
  const binding = issueWorkerReportBinding(summary, requestId);
  expect(binding?.dependencies).toEqual([]);
  const command = childReturn(producer, summary);
  expect((await ledger.apply({ expectedHead: ledger.current(), command: { ...command, workerReportBinding: structuredClone(binding) } })).ok).toBe(false);
  expect(issueWorkerReportBinding(makeSummary({ ...semanticCheckpoint, scopeId: "another-scope" }), requestId)).toBeUndefined();
  const unknownSource = makeSummary({ ...semanticCheckpoint, coveredSources: [{ ...digest, sourceRef: "unowned" }],
    coveredResults: [{ executionId: "unowned", callId: producer, sourceFingerprint }] });
  expect((await ledger.apply({ expectedHead: ledger.current(), command: { ...childReturn(producer, unknownSource),
    workerReportBinding: issueWorkerReportBinding(unknownSource, requestId) } })).ok).toBe(false);
  await commitDependencyCommand(ledger, { ...command, ...(issued ? { workerReportBinding: binding } : {}) });
  const pending = await openWorker(ledger, ["result-1"]);
  await commitDependencyCommand(ledger, { authority: "active_role", type: "begin_capability_execution", callId: pending,
    invocationAttempt: 1, capabilityId: "source.write", declaredEffect: "mutation", intent: "Wait for approval.",
    controlsJson: "{}", actionFingerprint: workerReportSummaryFingerprint("write") });
  const restored = createRoleCallLedger({ requestId, policy, checkpoint: structuredClone(captureRoleCallLedgerCheckpoint(ledger)) });
  const checkpoint = { ...identity, requestId, sourceRevision: head.revision };
  for (const active of [ledger, restored]) {
    const result = active.current().state.results[0]!;
    expect(workerReportContainsCheckpointDigest(result, checkpoint, digest)).toBe(issued);
    expect(workerReportContainsCheckpointDigest(result, checkpoint, covered)).toBe(false);
    expect(workerReportDisplaysCheckpointDigest(result, checkpoint, covered)).toBe(issued);
    expect(workerReportDisplaysCheckpointDigest(structuredClone(result), checkpoint, covered)).toBe(false);
    for (const change of [{ requestId: "other" }, { roleId: "planner" }, { callId: pending }, { scopeId: "other" },
      { sourceRevision: head.revision + 1 }, { evidenceScope: null }]) {
      expect(workerReportContainsCheckpointDigest(result, { ...checkpoint, ...change }, digest)).toBe(false);
      expect(workerReportDisplaysCheckpointDigest(result, { ...checkpoint, ...change }, covered)).toBe(false);
    }
    expect(workerReportContainsCheckpointDigest(result, checkpoint, { ...digest, digest: "Revised." })).toBe(false);
    expect(workerReportContainsCheckpointDigest(result, checkpoint, { ...digest, sourceFingerprint: workerReportSummaryFingerprint("other") })).toBe(false);
    expect(workerReportContainsCheckpointDigest(structuredClone(result), checkpoint, digest)).toBe(false);
  }
});
