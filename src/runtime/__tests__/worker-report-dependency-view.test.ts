import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { assertDependencyResultSource, projectDependencyResultCheckpointMessage,
  projectSelectedDependencyResultSources, scanDependencyResultSources } from "../context/semantic-compaction/super-dependency-result-source.js";
import type { SemanticCompactionCheckpoint } from "../context/semantic-compaction/contracts.js";
import { bindSuperWorkerCompactionSources, readSuperWorkerCompactionSidecar } from "../context/super-worker-compaction-sidecar.js";
import { projectUnsharedSuperDependencyResults } from "../context/super-dependency-observations.js";
import { resolveSuperDependencyObservationCompaction } from "../context/super-dependency-observation-compaction.js";
import { createRoleCallLedger, projectRoleCallDependencyResults } from "../orchestration/role-calls/index.js";
import { issueWorkerReportBinding, workerReportSummaryFingerprint } from "../orchestration/role-calls/worker-report-binding.js";
import { isWorkerPayloadDependencyContextValid } from "../orchestration/worker-capabilities/payload-dependency-validation.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { createRequestRoleCallPolicy } from "../request/role-call-policy.js";
import { projectWorkerPayloadDependencyResults } from "../steps/worker-decision/payload-dependency-results.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";
import { dependencyResultCompactionFixture, DEPENDENCY_BODY_MARKER } from "./support/dependency-result-compaction-fixture.js";

const authored = "Exact no-tool Worker finding.";
const limited = "Only this partial account was admitted.";

async function fixture(options: { compacted?: boolean; selectBoth?: boolean; unrelated?: boolean } = {}) {
  const policy = resolveRequestExecutionPolicy("supervisor-worker-v1");
  const ledger = createRoleCallLedger({ requestId: "worker-report-view", policy: createRequestRoleCallPolicy(policy) });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  async function open(dependencyResultRefs: string[]) {
    await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker",
      objective: "Use the selected evidence", dependencyResultRefs });
    return ledger.current().state.calls.at(-1)!;
  }
  await commit({ authority: "runtime", type: "create_root" });
  const first = await open([]);
  await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: first.callId,
    outcome: "completed", summary: authored });
  const a = ledger.current().state.results.at(-1)!;
  const second = await open([a.resultRef]);
  const ref = { resultRef: a.resultRef, producerCallId: first.callId };
  const row = options.compacted ? { ...ref, summary: limited, summaryProjection: { kind: "semantic_checkpoint" } }
    : { ...ref, summaryReference: { kind: "worker_result_summary", ...ref, summaryFingerprint: workerReportSummaryFingerprint(a.summary) } };
  const summary = JSON.stringify({ kind: "runtime_worker_execution_report_v1", callId: second.callId, parentCallId: "call-1",
    invocationAttempt: second.activationCount, evidence: { dependencyResults: [row] } });
  const workerReportBinding = issueWorkerReportBinding(summary, ledger.current().state.requestId);
  await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: second.callId,
    outcome: "completed", summary, ...(workerReportBinding ? { workerReportBinding } : {}) });
  const b = ledger.current().state.results.at(-1)!;
  const refs = options.selectBoth ? [a.resultRef, b.resultRef] : [b.resultRef];
  if (options.unrelated) {
    const unrelated = await open([]);
    await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1", childCallId: unrelated.callId,
      outcome: "completed", summary: "An independent conclusion." });
    refs.push(ledger.current().state.results.at(-1)!.resultRef);
  }
  const call = await open(refs);
  const head = ledger.current();
  const dependencies = projectRoleCallDependencyResults(head, call);
  const sourceList = projectSelectedDependencyResultSources(head, call);
  const overrides = new Map(sourceList.map((entry) => [entry.sourceRef, entry]));
  const settledResults = bindSuperWorkerCompactionSources<never[]>([], head, call.callId);
  const sidecar = readSuperWorkerCompactionSidecar(settledResults)!;
  const message: ChatMessage = { role: "user", content: JSON.stringify({ kind: "runtime_worker_assignment", dependencyResults: dependencies }) };
  return { head, call, a, b, dependencies, sourceList, overrides, sidecar, settledResults, message };
}

test("one selected report carries its absent full no-tool result exactly once; inherited evidence is independently compactable", async () => {
  const f = await fixture();
  expect(f.dependencies.map((row) => row.resultRef)).toEqual([f.b.resultRef]);
  expect(f.message.content.split(authored)).toHaveLength(2);
  const inherited = f.sourceList.find((source) => source.sourceRef === "inherited-dependency-result:" + f.a.resultRef)!;
  expect(JSON.parse(inherited.content)).not.toHaveProperty("receipt");
  expect(scanDependencyResultSources(f.message, f.overrides, f.sidecar)).toEqual(f.sourceList);
  expect(() => assertDependencyResultSource({ source: inherited, head: f.head, scopeCall: f.call })).not.toThrow();
  const payload = projectWorkerPayloadDependencyResults(f.dependencies);
  expect(isWorkerPayloadDependencyContextValid(payload, f.call, f.settledResults)).toBe(true);
  expect(isWorkerPayloadDependencyContextValid(payload, f.call, [])).toBe(false);
  const call = { callId: f.call.callId, invocationAttempt: f.call.activationCount };
  const shared: ChatMessage = { role: "user", content: JSON.stringify({ kind: "runtime_worker_assignment", ...call,
    dependencyResults: [{ ...f.dependencies[0], producerObjective: "Prior representation" }] }) };
  const extra = projectUnsharedSuperDependencyResults(f.dependencies, [shared], f.head.policy.authority, call);
  expect(extra[0]!.inheritedReportEvidence).toBeUndefined();
  expect(shared.content.split(authored)).toHaveLength(2);
  const checkpoint: SemanticCompactionCheckpoint = { kind: "runtime_semantic_compaction_checkpoint_v2", scopeId: "scope",
    sourceRevision: f.head.revision, requestId: f.head.state.requestId, currentRequestFingerprint: workerReportSummaryFingerprint("prompt"),
    roleId: "worker", callId: f.call.callId, objectiveFingerprint: workerReportSummaryFingerprint(f.call.objective!),
    allowedConsumers: ["worker.decision"], contextLane: "role_continuation", continuation: compactContinuation(),
    sourceDigests: [{ sourceRef: inherited.sourceRef, sourceFingerprint: inherited.sourceFingerprint, digest: limited }] };
  const projected = projectDependencyResultCheckpointMessage(f.message, checkpoint, f.overrides, f.sidecar)!;
  expect(projected.content).not.toContain(authored);
  expect(JSON.parse(projected.content).dependencyResults[0].inheritedReportEvidence[0].summaryProjection.sourceRef).toBe(inherited.sourceRef);
  expect(scanDependencyResultSources(projected, f.overrides, f.sidecar).map((source) => source.sourceRef))
    .toEqual(["dependency-result:" + f.b.resultRef]);
  const missing = new Map(f.overrides);
  missing.delete(inherited.sourceRef);
  expect(() => scanDependencyResultSources(f.message, missing, f.sidecar)).toThrow();
  const forged = { ...f.message, content: f.message.content.replace(authored, "different view") };
  expect(() => scanDependencyResultSources(forged, f.overrides, f.sidecar)).toThrow();
});

test("previously compacted dependencies cannot expose their original bytes through a later sparse Worker", async () => {
  const f = await fixture({ compacted: true });
  expect(f.dependencies[0]!.inheritedReportEvidence).toBeUndefined();
  expect(f.message.content).toContain(limited);
  expect(f.message.content).not.toContain(authored);
  expect(f.sourceList).toHaveLength(1);
  expect(f.sourceList[0]!.content).not.toContain(authored);
});

test("an independently selected full source never gains a second body from the sibling referencing it", async () => {
  const f = await fixture({ selectBoth: true });
  expect(f.dependencies.every((row) => row.inheritedReportEvidence === undefined)).toBe(true);
  expect(f.message.content.split(authored)).toHaveLength(2);
});

test("a selected sibling cannot borrow an unrelated sibling's inherited report binding", async () => {
  const f = await fixture({ unrelated: true });
  const [b, other] = f.dependencies;
  const { inheritedReportEvidence, ...direct } = b!;
  const moved = [direct, { ...other!, inheritedReportEvidence }];
  const forged = { ...f.message, content: JSON.stringify({ kind: "runtime_worker_assignment", dependencyResults: moved }) };
  expect(() => scanDependencyResultSources(forged, f.overrides, f.sidecar)).toThrow();
  expect(isWorkerPayloadDependencyContextValid(moved, f.call, f.settledResults)).toBe(false);
});

test("one-copy Worker input retains both independently eligible sources across partial and full compaction", async () => {
  const f = await dependencyResultCompactionFixture({ retainWorkerReportBinding: true });
  const extension = resolveSuperDependencyObservationCompaction(f.sidecar);
  const overrides = new Map(f.sidecar.sources.map((source) => [source.sourceRef, source]));
  const visible = f.controller().project(f.messages);
  const rows = (messages: readonly ChatMessage[]) => JSON.parse(messages.find((message) =>
    message.content?.includes('"kind":"runtime_worker_assignment"'))!.content!).dependencyResults;
  expect(rows(visible)[0].observations).toBeUndefined();
  expect(JSON.stringify(rows(visible)).split(DEPENDENCY_BODY_MARKER)).toHaveLength(2);
  const scanned = extension.scanCompactionSources(visible, f.scopeId, overrides, f.sidecar).map((entry) => entry.source.sourceRef);
  expect(scanned).toEqual(expect.arrayContaining(["capability-execution-1", "dependency-result:" + f.selected.resultRef]));
  const fullyCompacted = await f.compact(visible);
  const full = f.store.get(f.scopeId)!;
  expect(JSON.stringify(fullyCompacted)).not.toContain(DEPENDENCY_BODY_MARKER);
  const reportOnly = { ...full, sourceDigests: full.sourceDigests.filter((entry) => entry.sourceRef.startsWith("dependency-result:")) };
  const partial = extension.projectCheckpointMessages(visible, f.scopeId, reportOnly, overrides);
  expect(rows(partial)[0].summaryProjection.kind).toBe("semantic_checkpoint");
  expect(rows(partial)[0].observations[0].executionId).toBe("capability-execution-1");
  expect(JSON.stringify(rows(partial)).split(DEPENDENCY_BODY_MARKER)).toHaveLength(2);
});
