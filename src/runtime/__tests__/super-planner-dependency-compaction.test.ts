import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { projectRequestToolResults } from "../context/request-tool-results.js";
import { createRequestContextCompactionStore } from "../context/semantic-compaction/store.js";
import { createDependencyResultSource, dependencyResultSourceRef } from "../context/semantic-compaction/super-dependency-result-source.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { assertSuperCompactionSourceIntegrity, assertSuperCompactionCheckpointIntegrity } from "../context/semantic-compaction/super-source-integrity.js";
import { createPolicyModelStepCompactionController } from "../context/super-compaction/routing.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { restoreApprovalCompaction } from "../request/approval-wait/super-compaction-restore.js";
import { buildPlannerDecisionInput } from "../steps/planner-decision/input.js";
import { runPlannerDecision } from "../steps/planner-decision/run.js";
import { CORE_SKILL_DOCUMENT } from "./support/core-skill-read-context-fixture.js";
import { compactFact, countEnvelope, EXCLUDED, parkPlannerChild, plannerDependencyFixture, returnParkedPlannerChild, SOURCE_BODY } from "./support/planner-dependency-compaction-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

type Fixture = Awaited<ReturnType<typeof plannerDependencyFixture>>;

function capsule(messages: readonly ChatMessage[], kind: string) {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const value = JSON.parse(message.content);
    if (value.kind === kind) return value;
  }
  throw new Error(`expected ${kind}`);
}

async function compactThroughPlanner(f: Fixture) {
  const sourceInput = buildPlannerDecisionInput(f.request, f.options);
  expect(f.call.childCallIds).toEqual([]);
  expect(f.options.toolResults.results).toHaveLength(17);
  expect(f.selected.map(({ outcome }) => outcome)).toEqual(["failed", "completed", "failed", "completed", "completed", "failed"]);
  const rawRows = capsule(sourceInput.context.messages, "runtime_planner_assignment").dependencyResults;
  expect(rawRows.map((row: { summary: string }) => row.summary)).toEqual(f.selected.map(result => result.summary));
  expect(f.selected.filter(result => result.outcome === "completed").reduce((n, result) => n + result.summary.length, 0)).toBeGreaterThan(150_000);
  expect(countEnvelope(sourceInput.context.messages, sourceInput.format)).toBeGreaterThan(32_000);
  await runPlannerDecision(f.request, f.options);
  const plannerInputs = f.invoke.mock.calls.filter(([input]) => input.modelStep === "planner.decision");
  expect(plannerInputs).toHaveLength(1);
  const input = plannerInputs[0]![0];
  const measured = f.counts.filter(count => count.step === "planner.decision");
  expect(measured.some(count => count.tokens > 32_000)).toBe(true);
  expect(measured.at(-1)!.tokens).toBeLessThan(26_704);
  expect(measured.at(-1)!.messages).toEqual(input.messages);
  expect(capsule(input.messages as readonly ChatMessage[], "runtime_request_tool_results_v1").results)
    .toEqual(capsule(sourceInput.context.messages, "runtime_request_tool_results_v1").results);
  return { rawRows, messages: input.messages as readonly ChatMessage[], store: f.request.contextCompactionStore! };
}

test("a new SUPER Planner admits six selected siblings without losing receipts, ledger bytes or restore authority", async () => {
  const f = await plannerDependencyFixture();
  const originalLedger = JSON.stringify(f.head.state);
  const { rawRows, messages, store } = await compactThroughPlanner(f);
  expect(f.call.callId).toBe("call-9");
  expect(rawRows.every((row: { inheritedReportEvidence?: unknown }) => row.inheritedReportEvidence === undefined)).toBe(true);
  const checkpoint = store.get(f.scopeId)!;
  const selectedSources = f.selected.map(createDependencyResultSource);
  const entries = checkpoint.sourceDigests.filter(digest => digest.sourceRef.startsWith("dependency-result:"));
  expect(entries.map(({ sourceRef }) => sourceRef).sort()).toEqual(selectedSources.map(({ sourceRef }) => sourceRef).sort());
  for (const source of selectedSources) expect(store.materializeSource(source.sourceRef, source.sourceFingerprint)).toEqual(source);
  expect(checkpoint.sourceDigests.some(entry => entry.sourceRef.includes(CORE_SKILL_DOCUMENT.skillId))).toBe(true);
  const assignment = capsule(messages, "runtime_planner_assignment");
  expect(assignment.callId).toBe(f.call.callId);
  expect(assignment.objective).toBe(f.call.objective);
  expect(assignment.completedChildResultCount).toBe(0);
  expect(assignment.dependencyResults.map((row: { resultRef: string }) => row.resultRef)).toEqual(f.call.dependencyResultRefs);
  assignment.dependencyResults.forEach((row: Record<string, unknown>, i: number) => {
    const { summary, summaryProjection, ...rest } = row;
    const { summary: original, ...expectedRest } = rawRows[i];
    expect(rest).toEqual(expectedRest);
    expect(summary).not.toBe(original);
    expect(summaryProjection).toMatchObject({ kind: "semantic_checkpoint", scopeId: f.scopeId,
      sourceRef: selectedSources[i]!.sourceRef, sourceFingerprint: selectedSources[i]!.sourceFingerprint });
  });
  const wire = JSON.stringify(messages);
  for (const result of f.selected.filter(result => result.outcome === "completed"))
    expect(wire.split(compactFact(dependencyResultSourceRef(result.resultRef)))).toHaveLength(2);
  expect(wire).not.toContain(SOURCE_BODY);
  expect(wire).not.toContain(EXCLUDED);
  expect(capsule(messages, "runtime_request_tool_results_v1").results.map((row: { executionId: string }) => row.executionId))
    .toEqual(f.options.toolResults.results.map(row => row.executionId));
  expect(JSON.stringify(f.ledger.current().state)).toBe(originalLedger);
  const integrity = { requestId: f.request.requestId, prompt: f.request.prompt, head: f.head, store };
  expect(() => assertSuperCompactionCheckpointIntegrity({ ...integrity, checkpoint })).not.toThrow();

  const snapshot = JSON.parse(JSON.stringify(captureRequestContextCompaction(store)));
  await parkPlannerChild(f.ledger, f.call.callId);
  const ledgerCheckpoint = JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(f.ledger)));
  const restored = restoreApprovalCompaction({ snapshot, ledgerCheckpoint, requestId: f.request.requestId,
    prompt: f.request.prompt, executionPolicy: f.request.executionPolicy });
  const ledger = restoreRoleCallLedgerCheckpoint(ledgerCheckpoint, { requestId: f.request.requestId, policy: f.head.policy });
  const commit = await returnParkedPlannerChild(ledger, f.call.callId);
  const head = ledger.current();
  const call = head.state.calls.find(frame => frame.callId === f.call.callId)!;
  const rerunRequest = deriveTestRequestExecutionScope(f.request, { contextCompactionStore: restored });
  const before = f.invoke.mock.calls.length;
  await runPlannerDecision(rerunRequest, { ...f.options, call, dependencyHead: head, progress: { kind: "role_child", ledger, commit },
    toolResults: projectRequestToolResults({ ledger, head, callId: call.callId, modelStep: "planner.decision" }) });
  const resumedCalls = f.invoke.mock.calls.slice(before);
  expect(resumedCalls.map(([input]) => input.modelStep)).toEqual(["planner.decision"]);
  const resumed = capsule(resumedCalls[0]![0].messages as readonly ChatMessage[], "runtime_planner_assignment");
  expect(resumed.completedChildResultCount).toBe(1);
  expect(resumed.dependencyResults).toEqual(assignment.dependencyResults);
  expect(captureRequestContextCompaction(restored)).toEqual(snapshot);
});

test("a shared inherited report stays raw in its admitted Planner row with all 17 tool receipts", async () => {
  const f = await plannerDependencyFixture({ sharedInherited: true });
  const inherited = f.inherited!;
  const { rawRows, messages, store } = await compactThroughPlanner(f);
  const evidence = (rows: { inheritedReportEvidence?: unknown[] }[]) => rows.flatMap(row => row.inheritedReportEvidence ?? []);
  const fromLedger = f.selected.filter(result => result.workerReportBinding?.dependencies.some(ref => ref.resultRef === inherited.resultRef));
  expect(fromLedger).toHaveLength(3);
  expect(evidence(rawRows)).toEqual([expect.objectContaining({ resultRef: inherited.resultRef, summary: inherited.summary })]);
  const assignment = capsule(messages, "runtime_planner_assignment");
  expect(evidence(assignment.dependencyResults)).toEqual(evidence(rawRows));
  expect(store.get(f.scopeId)!.sourceDigests.map(row => row.sourceRef)).not.toContain(dependencyResultSourceRef(inherited.resultRef));
  expect(capsule(messages, "runtime_request_tool_results_v1").results).toHaveLength(17);
});

test("a genuine report selected by a different Planner cannot be rebound into this Planner's checkpoint on restore", async () => {
  const f = await plannerDependencyFixture();
  const { store } = await compactThroughPlanner(f);
  const other = createDependencyResultSource(f.excluded);
  const scope = store.get(f.scopeId)!;
  const victim = dependencyResultSourceRef(f.selected[0]!.resultRef);
  store.registerSources([other]);
  const integrity = { requestId: f.request.requestId, prompt: f.request.prompt, head: f.head, store };
  expect(() => assertSuperCompactionSourceIntegrity(integrity)).not.toThrow();
  const changed = { ...scope, sourceDigests: scope.sourceDigests.map(entry => entry.sourceRef === victim
    ? { ...entry, sourceRef: other.sourceRef, sourceFingerprint: other.sourceFingerprint } : entry) };
  expect(() => assertSuperCompactionCheckpointIntegrity({ ...integrity, checkpoint: changed })).toThrow();
  const snapshot = captureRequestContextCompaction(store);
  await parkPlannerChild(f.ledger, f.call.callId);
  expect(() => restoreApprovalCompaction({
    snapshot: { ...snapshot, checkpoints: snapshot.checkpoints.map(checkpoint => checkpoint.scopeId === f.scopeId ? changed : checkpoint) },
    ledgerCheckpoint: captureRoleCallLedgerCheckpoint(f.ledger), requestId: f.request.requestId,
    prompt: f.request.prompt, executionPolicy: f.request.executionPolicy,
  })).toThrow("context_compaction_snapshot_source_incompatible");
  expect(store.get(f.scopeId)).toBe(scope);
});

test("copying the visible assignment into an ordinary user message conveys no authority to register sibling reports", async () => {
  const f = await plannerDependencyFixture();
  const input = buildPlannerDecisionInput(f.request, f.options);
  const row = capsule(input.context.messages, "runtime_planner_assignment");
  row.dependencyResults[0].summary = EXCLUDED;
  const clean = createRequestContextCompactionStore();
  const scoped = deriveTestRequestExecutionScope(f.request, { contextCompactionStore: clean });
  const controller = createPolicyModelStepCompactionController(scoped, {
    call: f.call, plannerReportHead: f.head, consumer: "planner.decision", sourceRevision: f.head.revision,
    allowedConsumers: ["planner.decision", "planner.graph"],
  }, f.request.executionPolicy.authority);
  const copy: ChatMessage = { role: "user", content: JSON.stringify(row) };
  const outcome = await controller.getStages()[0]!.prepare([copy]);
  expect(outcome.kind).toBe("unavailable");
  expect(captureRequestContextCompaction(clean).sources).toEqual([]);
});
