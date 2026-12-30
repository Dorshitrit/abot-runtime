import { afterEach, beforeEach, expect, test } from "vitest";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import {
  createDependencyResultSource, dependencyResultSourceRef, projectSelectedDependencyResultSources,
} from "../context/semantic-compaction/super-dependency-result-source.js";
import { assertSuperCompactionSourceIntegrity, assertSuperCompactionCheckpointIntegrity } from "../context/semantic-compaction/super-source-integrity.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { restoreApprovalCompaction } from "../request/approval-wait/super-compaction-restore.js";
import { readInvalidOutputCapsules } from "./support/invalid-output-request.js";
import { compactFact, EXCLUDED, plannerDependencyFixture, SOURCE_BODY } from "./support/planner-dependency-compaction-fixture.js";
import { commitDependencyCommand } from "./support/super-dependency-observation-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test.each([false, true])("a direct Worker compacts six selected sibling results under pressure (shared evidence %s)", async sharedInherited => {
  const f = await plannerDependencyFixture({ sharedInherited });
  const original = JSON.stringify(f.head.state);
  const before = f.invoke.mock.calls.length;
  expect(f.call.roleId).toBe("worker");
  expect(f.selected.map(row => row.outcome)).toEqual(["failed", "completed", "failed", "completed", "completed", "failed"]);
  expect(f.selected.reduce((size, row) => size + row.summary.length, 0)).toBeGreaterThan(150_000);
  expect(f.head.state.capabilityExecutions).toHaveLength(17);
  const result = await f.runWorker();
  expect(result.action).toBe("return_result");
  const inputs = f.invoke.mock.calls.slice(before).map(([input]) => input).filter(input => input.modelStep === "worker.decision");
  expect(inputs).toHaveLength(1);
  const measured = f.counts.filter(count => count.step === "worker.decision");
  expect(measured.some(count => count.tokens > 32_000)).toBe(true);
  expect(measured.at(-1)!.tokens).toBeLessThan(26_704);
  expect(measured.at(-1)!.messages).toEqual(inputs[0]!.messages);
  const wire = JSON.stringify(inputs[0]!.messages);
  expect(wire).not.toContain(SOURCE_BODY);
  expect(wire).not.toContain(EXCLUDED);
  const assignment = readInvalidOutputCapsules(inputs[0]!, "runtime_worker_assignment")[0]!;
  expect(assignment.callId).toBe(f.call.callId);
  expect(assignment.objective).toBe(f.call.objective);
  const previous = readInvalidOutputCapsules(inputs[0]!, "runtime_request_tool_results_v1")
    .filter(packet => packet.source === "previous_worker");
  const dependencies = [...(assignment.dependencyResults ?? []), ...previous.flatMap(packet => packet.dependencyResults)];
  expect(dependencies.map(row => row.resultRef).sort()).toEqual([...f.call.dependencyResultRefs].sort());
  for (const row of dependencies) {
    const selected = f.selected.find(result => result.resultRef === row.resultRef)!;
    expect(row.producerCallId).toBe(selected.producerCallId);
    expect(row.outcome).toBe(selected.outcome);
    if (row.roleId === "worker") expect(row).not.toHaveProperty("producerObjective");
    if (row.roleId === "planner") expect(row.producerObjective).toBe("Assess assigned batch 0.");
  }
  const store = f.request.contextCompactionStore!;
  const checkpoint = store.get(f.scopeId)!;
  const sources = projectSelectedDependencyResultSources(f.head, f.call);
  for (const result of f.selected.filter(row => row.outcome === "completed")) {
    const source = createDependencyResultSource(result);
    expect(store.materializeSource(source.sourceRef, source.sourceFingerprint)).toEqual(source);
    expect(wire.split(compactFact(source.sourceRef))).toHaveLength(2);
  }
  if (f.inherited) {
    const ref = f.inherited.resultRef;
    expect(f.selected.filter(row => row.workerReportBinding?.dependencies.some(dep => dep.resultRef === ref))).toHaveLength(3);
    expect(sources.filter(row => row.sourceRef === dependencyResultSourceRef(ref, true))).toHaveLength(1);
    expect(sources.some(row => row.sourceRef === dependencyResultSourceRef(ref))).toBe(false);
  }
  expect(JSON.stringify(f.ledger.current().state)).toBe(original);
  expect(() => assertSuperCompactionCheckpointIntegrity({
    requestId: f.request.requestId, prompt: f.request.prompt, head: f.head, store, checkpoint,
  })).not.toThrow();
});

async function parkedAfterHistoricalPlanner() {
  const f = await plannerDependencyFixture({ historicalPlanner: true, sharedInherited: true });
  const { head, ledger, call, scopeId } = f;
  const { requestId, prompt, executionPolicy } = f.request;
  const store = f.request.contextCompactionStore!;
  const selectedSources = projectSelectedDependencyResultSources(head, call);
  expect(selectedSources).toEqual(f.selected.map(createDependencyResultSource));
  store.registerSources(selectedSources);
  store.commit({
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId, currentRequestFingerprint: hash(prompt),
    roleId: "planner", callId: call.callId, scopeId, sourceRevision: head.revision,
    objectiveFingerprint: hash(call.objective!), contextLane: "role_continuation",
    allowedConsumers: ["planner.decision", "planner.graph"],
    sourceDigests: selectedSources.map(({ sourceRef, sourceFingerprint }) => ({
      sourceRef, sourceFingerprint, digest: compactFact(sourceRef),
    })),
    continuation: createSuperContinuation("Checked the selected reports."),
  });
  const commit = (command: unknown) => commitDependencyCommand(ledger, command);
  await commit({ authority: "runtime", type: "return_child", callerCallId: "call-1",
    childCallId: call.callId, outcome: "completed", summary: "The historical review finished." });
  await commit({ authority: "active_role", type: "open_child", callerCallId: "call-1", roleId: "worker",
    objective: "Verify the assessment independently." });
  const worker = ledger.current().state.calls.at(-1)!;
  await commit({ authority: "active_role", type: "begin_capability_execution", callId: worker.callId,
    invocationAttempt: worker.activationCount, capabilityId: "read_document", declaredEffect: "observation",
    intent: "Check the assessment.", controlsJson: "{}" });
  const ledgerCheckpoint = JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(ledger)));
  const restore = (snapshot: ReturnType<typeof captureRequestContextCompaction>) =>
    restoreApprovalCompaction({ snapshot, ledgerCheckpoint, requestId, prompt, executionPolicy });
  return { ...f, store, restore, worker, ledgerCheckpoint,
    integrity: { requestId, prompt, head: ledger.current(), store } };
}

test("a completed Planner's original checkpoint survives a later direct Worker wait without replay", async () => {
  const f = await parkedAfterHistoricalPlanner();
  const before = f.invoke.mock.calls.length;
  const snapshot = captureRequestContextCompaction(f.store);
  const store = f.restore(JSON.parse(JSON.stringify(snapshot)));
  expect(captureRequestContextCompaction(store)).toEqual(snapshot);
  const restored = restoreRoleCallLedgerCheckpoint(f.ledgerCheckpoint, {
    requestId: f.request.requestId, policy: f.head.policy,
  });
  expect(restored.current().state).toEqual(f.ledger.current().state);
  expect(restored.current().state.activeCallId).toBe(f.worker.callId);
  expect(f.worker.parentCallId).toBe("call-1");
  expect(f.invoke.mock.calls).toHaveLength(before);
});

test("a genuine sibling result selected by another historical Planner cannot replace a checkpoint source", async () => {
  const f = await parkedAfterHistoricalPlanner();
  const { store, scopeId, integrity } = f;
  const other = createDependencyResultSource(f.excluded);
  const scope = store.get(scopeId)!;
  const victim = dependencyResultSourceRef(f.selected[0]!.resultRef);
  store.registerSources([other]);
  expect(() => assertSuperCompactionSourceIntegrity(integrity)).not.toThrow();
  const changed = { ...scope, sourceDigests: scope.sourceDigests.map(entry => entry.sourceRef === victim
    ? { ...entry, sourceRef: other.sourceRef, sourceFingerprint: other.sourceFingerprint } : entry) };
  expect(() => assertSuperCompactionCheckpointIntegrity({ ...integrity, checkpoint: changed })).toThrow();
  const snapshot = captureRequestContextCompaction(store);
  expect(() => f.restore({ ...snapshot, checkpoints: [changed] })).toThrow("context_compaction_snapshot_source_incompatible");
  expect(store.get(scopeId)).toBe(scope);
});

test("altering historical source text and its stored fingerprint cannot change the canonical report", async () => {
  const f = await parkedAfterHistoricalPlanner();
  const snapshot = captureRequestContextCompaction(f.store);
  const [first, ...others] = snapshot.sources;
  const content = JSON.stringify({ ...JSON.parse(first!.content), summary: EXCLUDED });
  const changed = { ...first!, content, sourceFingerprint: hash(content) };
  const scope = f.store.get(f.scopeId)!;
  const sourceDigests = scope.sourceDigests.map(entry => entry.sourceRef === changed.sourceRef
    ? { ...entry, sourceFingerprint: changed.sourceFingerprint } : entry);
  expect(() => f.restore({ ...snapshot, sources: [changed, ...others], checkpoints: [{ ...scope, sourceDigests }] }))
    .toThrow("context_compaction_snapshot_source_incompatible");
});
