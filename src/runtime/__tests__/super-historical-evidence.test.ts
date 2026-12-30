import { afterEach, beforeEach, expect, test } from "vitest";
import { scanCompactionSources } from "../context/model-step-compaction-projection.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { createDependencyResultSource } from "../context/semantic-compaction/super-dependency-result-source.js";
import { createStoredCheckpointMatcher } from "../context/super-result-handoff-digests.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { projectHistoricalHandoffs } from "../context/super-historical-evidence.js";
import { projectSemanticCompactionDependencyResults } from "../context/semantic-compaction/dependency-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { buildCompletedSupervisorChildContinuationParts } from "../steps/supervisor-decision/resume.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { commit } from "./support/super-mixed-compaction-fixture.js";
import { createWorkerHandoffFixture } from "./support/worker-handoff-compaction-fixture.js";
import { workerReportCheckpointDigestFixture } from "./support/worker-report-checkpoint-digests-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("an indirect Worker receives the original evidence without the earlier Worker's plan", async () => {
  const f = await workerReportCheckpointDigestFixture(undefined, "own", false, "relay");
  const owner = JSON.stringify(f.firstInput.messages);
  const relay = JSON.stringify(f.followUpInput!.messages);
  expect(owner).toContain("Four document inspections have settled.");
  expect(relay).toContain("inheritedReportEvidence");
  expect(relay).not.toContain("producerObjective");
  expect(relay).not.toContain("accepted_model_judgment");
  expect(relay).not.toContain("Four document inspections have settled.");
  for (const entry of f.digests) expect(relay).toContain(entry.digest);
  expect(f.firstResult.summary).toContain("Four document inspections have settled.");
});

test("a Supervisor sees the later observation and prior sources without reviving the earlier task", async () => {
  const f = await createWorkerHandoffFixture({ lateEvidence: true });
  const pending = "Read the remaining document next.";
  f.store.commit({ ...f.checkpoint, continuation: { ...f.checkpoint.continuation, currentState: pending } });
  const decision = await runWorkerDecision(f.request, f.decisionOptions);
  if (decision.action !== "return_result") throw new Error("expected a report");
  expect(JSON.stringify(f.invoke.mock.calls.at(-1)![0].messages)).toContain(pending);
  expect(decision.result).toContain(pending);
  const head = await commit(f.ledger, { authority: "runtime", type: "return_child",
    callerCallId: f.call.parentCallId, childCallId: f.call.callId, outcome: "completed",
    summary: decision.result, workerReportBinding: decision.workerReportBinding });
  const root = head.state.calls[0]!;
  const handoff = createSuperResultHandoffProjection(head, root, () => undefined);
  const messages = buildCompletedSupervisorChildContinuationParts(head).at(-1)!.messages;
  const bound = [...handoff.projectProviderMessages(messages)];
  const before = JSON.stringify(bound);
  const delivered = projectHistoricalHandoffs(bound, f.request.requestId);
  const child = JSON.parse(delivered.at(-1)!.content);
  const tools = child.evidence.requestToolResults;
  expect(JSON.stringify(delivered)).not.toContain(pending);
  expect(tools.results.at(-1).executionId).toBe(f.view.results.at(-1)!.executionId);
  expect(tools.semanticCheckpoint.coveredSources).toEqual(f.checkpoint.sourceDigests);
  expect(tools.semanticCheckpoint).not.toHaveProperty("continuation");
  expect(JSON.stringify(bound)).toBe(before);
  expect(projectHistoricalHandoffs(bound, "other-request")).toEqual(bound);
  const unbound = bound.map(message => ({ ...message }));
  expect(projectHistoricalHandoffs(unbound, f.request.requestId)).toBe(unbound);

  const [{ source }] = scanCompactionSources([messages.at(-1)!], "role:supervisor:call-1:continuation", new Map());
  const projected = handoff.forCompaction([source])(source);
  expect(projected.content).not.toContain(pending);
  expect(projected.sourceFingerprint).toBe(hash(projected.content));
  const packet = JSON.parse(JSON.parse(projected.content).content);
  expect(JSON.parse(packet.summary).evidence.requestToolResults).toEqual(tools);
  expect(source.content).toContain(pending);
  expect(head.state.results.at(-1)!.summary).toBe(decision.result);
});

test("a nested dependency keeps the source evidence without private Worker context after restore", async () => {
  const f = await workerReportCheckpointDigestFixture(undefined, "inherited", false, "full");
  const head = f.followUpHead!;
  const call = head.state.calls.at(-1)!;
  const snapshot = JSON.stringify(captureRequestContextCompaction(f.request.contextCompactionStore!));
  const store = restoreRequestContextCompaction(JSON.parse(snapshot));
  const source = createDependencyResultSource(f.secondResult);
  const handoff = createSuperResultHandoffProjection(head, call, () => undefined);
  const projected = handoff.forCompaction([source])(source);
  const expected = JSON.parse(f.secondResult.summary);
  const checkpoint = expected.evidence.dependencyResults[0].semanticCheckpoints[0];
  expect(checkpoint.continuation.currentState).toBe("Four document inspections have settled.");
  delete checkpoint.continuation;
  const visible = JSON.parse(JSON.parse(projected.content).summary);
  const { assessment, presenceEffect: _meaning, ownExecution, ...history } = expected;
  const { presenceEffect: _description, ...counts } = ownExecution;
  expect(assessment.established).toBeTruthy();
  expect(counts.settledExecutionCount).toBe(1);
  expect(visible).toEqual({ ...history, ownExecution: counts, presenceEffect: expect.any(String) });
  expect(projected.sourceFingerprint).toBe(hash(projected.content));
  expect(source).toEqual(createDependencyResultSource(f.secondResult));
  expect(handoff.forCompaction([])(source)).toBe(source);
  expect(store.get(checkpoint.scopeId)?.continuation.currentState).toBe("Four document inspections have settled.");
  expect(JSON.stringify(captureRequestContextCompaction(store))).toBe(snapshot);
});

test.each(["", "Canonical runtime context:\n"])("controls preserve the carrier and only share evidence, prefix=%s", async prefix => {
  const f = await workerReportCheckpointDigestFixture(undefined, "own", false, "full");
  const head = f.followUpHead!;
  const call = head.state.calls.at(-1)!;
  const { requestId, prompt } = f.request;
  const store = restoreRequestContextCompaction(JSON.parse(JSON.stringify(captureRequestContextCompaction(f.request.contextCompactionStore!))));
  const consumer = "capability.controls" as const;
  const rows = projectSemanticCompactionDependencyResults({ requestId, prompt, head, call, consumer, store });
  const identity = { callId: call.callId, invocationAttempt: call.activationCount };
  const assignment = prefix ? { worker: identity } : { ...identity, kind: "runtime_worker_capability_execution_assignment" };
  const handoff = createSuperResultHandoffProjection(head, call, () => undefined,
    undefined, undefined, createStoredCheckpointMatcher(head, { store, prompt, consumer }));
  const render = (dependencyResults: readonly unknown[]) => {
    const content = prefix + JSON.stringify({ ...assignment, dependencyResults });
    const delivered = projectHistoricalHandoffs([...handoff.projectProviderMessages([{ role: "user", content }])], requestId);
    const body = delivered[0]!.content;
    expect(body).not.toContain("producerObjective");
    expect(body.startsWith(prefix)).toBe(true);
    expect(body).not.toContain("Four document inspections have settled.");
    return JSON.parse(body.slice(prefix.length)).dependencyResults;
  };
  const direct = render(rows);
  expect(rows[0]!.producerObjective).toBeTruthy();
  expect(JSON.parse(direct[0].summary)).not.toHaveProperty("assessment");
  expect(JSON.parse(direct[0].summary).executionOutcomes).toEqual(JSON.parse(rows[0]!.summary).executionOutcomes);
  expect(direct[0].evidence.requestToolResults.semanticCheckpoint.coveredSources).toEqual(f.digests);
  expect(direct[0].semanticCheckpoints[0]).not.toHaveProperty("continuation");
  const compacted = render([{ ...rows[0], summary: "Covered.", summaryProjection: { kind: "semantic_checkpoint" } }]);
  expect(compacted[0].semanticCheckpoints[0].sourceDigests).toEqual(f.digests);
  expect(compacted[0].summary).toBe("Covered.");
});
