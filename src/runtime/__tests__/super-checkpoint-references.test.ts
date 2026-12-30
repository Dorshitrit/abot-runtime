import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { projectSemanticCompactionDependencyResults } from "../context/semantic-compaction/dependency-results.js";
import { createDependencyResultSource } from "../context/semantic-compaction/super-dependency-result-source.js";
import { projectBoundCheckpoints } from "../context/super-checkpoint-references.js";
import { createStoredCheckpointMatcher, createSuperResultHandoffDigestLookup } from "../context/super-result-handoff-digests.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { projectWorkerDecisionEvidence } from "../context/super-worker-decision-evidence.js";
import { bindSuperWorkerCompactionSources, readSuperWorkerCompactionSidecar } from "../context/super-worker-compaction-sidecar.js";
import { visibleDependencyWrites } from "../context/super-visible-write-dependencies.js";
import { workerReportCheckpointDigestFixture } from "./support/worker-report-checkpoint-digests-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const fixture = () => workerReportCheckpointDigestFixture(undefined, "own", false, "full");
type Fixture = Awaited<ReturnType<typeof fixture>>;

function roots(messages: unknown) {
  if (!Array.isArray(messages)) throw new Error("Expected gateway messages.");
  return messages.flatMap(message => {
    if (message.role !== "user") return [];
    try {
      const packet = JSON.parse(message.content);
      if (packet.kind === "runtime_child_result") return [packet];
      return packet.dependencyResults ?? [];
    } catch { return []; }
  });
}

test("the last dependency retains the checkpoint evidence without the producer's next turn", async () => {
  const { followUpInput, supervisorInput, firstResult, secondResult, head } = await fixture();
  const last = head.state.results.at(-1)!;
  const saved = JSON.parse(secondResult.summary).evidence.dependencyResults[0];
  const [checkpoint] = saved.semanticCheckpoints;
  const [earlier, later] = roots(followUpInput!.messages);
  const supervisor = roots(supervisorInput.messages);
  expect(earlier.semanticCheckpointReference).toEqual({
    ownerResultRef: later.resultRef, resultRef: firstResult.resultRef,
    scopeId: checkpoint.scopeId, sourceRevision: checkpoint.sourceRevision,
  });
  expect(earlier).not.toHaveProperty("semanticCheckpoints");
  const { continuation, sourceDigests, ...historical } = checkpoint;
  expect(continuation.currentState).toBe("Four document inspections have settled.");
  const retained = later.evidence.dependencyResults[0];
  expect(retained).not.toHaveProperty("semanticCheckpointReference");
  expect(retained.summaryReference).toEqual(saved.summaryReference);
  expect(retained.semanticCheckpoints).toEqual([{ ...historical, sourceDigests:
    sourceDigests.map(({ sourceRef, sourceFingerprint }: Record<string, string>) => ({
      sourceRef, sourceFingerprint, digestReference: {
        resultRef: firstResult.resultRef, scopeId: checkpoint.scopeId, field: "coveredSources",
      },
    })),
  }]);
  expect(supervisor.map(row => row.resultRef)).toEqual([firstResult.resultRef, secondResult.resultRef, last.resultRef]);
  for (const row of supervisor.slice(1))
    expect(row.evidence.dependencyResults[0].summaryReference).toEqual(saved.summaryReference);
  const supervisorWire = JSON.stringify(supervisor);
  expect(supervisorWire).not.toContain(continuation.currentState);
  for (const { digest } of sourceDigests) expect(supervisorWire).toContain(digest);
  expect(last.resultRef).toBe(supervisor[2].resultRef);
  expect(JSON.parse(last.summary).evidence.dependencyResults[0].semanticCheckpoints).toEqual(saved.semanticCheckpoints);
  expect(JSON.stringify(last)).not.toContain("semanticCheckpointReference");
});

test("the compacted summary and checkpoint evidence remain independently available", async () => {
  const { followUpInput, firstResult, secondResult } =
    await workerReportCheckpointDigestFixture(undefined, "own", false, "compacted");
  const [direct, later] = roots(followUpInput!.messages);
  const nested = later.evidence.dependencyResults[0];
  const { sourceRef, sourceFingerprint } = createDependencyResultSource(firstResult);
  expect(direct.summaryProjection).toMatchObject({ kind: "compacted_result_handoff", sourceRef, sourceFingerprint });
  expect(direct.summary).toBe("All four sources inspected.");
  expect(nested.summaryProjection).toMatchObject({ kind: "semantic_checkpoint", sourceRef, sourceFingerprint });
  expect(nested).not.toHaveProperty("summaryReference");
  expect(direct.semanticCheckpointReference).toMatchObject({
    ownerResultRef: secondResult.resultRef, resultRef: firstResult.resultRef,
  });
  expect(direct).not.toHaveProperty("semanticCheckpoints");
  const [stored] = JSON.parse(secondResult.summary).evidence.dependencyResults[0].semanticCheckpoints;
  const { continuation, ...historical } = stored;
  expect(continuation).toBeDefined();
  expect(nested.semanticCheckpoints).toEqual([historical]);
});

function handoff(f: Fixture, split: boolean, changeCheckpoint = false) {
  const { requestId, prompt } = f.request;
  const store = f.request.contextCompactionStore!;
  const head = f.followUpHead!;
  const call = head.state.calls.at(-1)!;
  const consumer = split ? "worker.decision" : "capability.controls";
  const dependencyResults = projectSemanticCompactionDependencyResults({ requestId, prompt, head, call, consumer, store });
  const assignment = { kind: "runtime_worker_assignment", callId: call.callId, parentCallId: call.parentCallId,
    depth: call.depth, invocationAttempt: call.activationCount, objective: call.objective, dependencyResults };
  const content = JSON.stringify(assignment, (key, value) =>
    changeCheckpoint && key === "currentState" ? "Different findings at this revision." : value);
  const projection = createSuperResultHandoffProjection(head, call,
    createSuperResultHandoffDigestLookup(head, call, store, prompt), undefined, undefined,
    createStoredCheckpointMatcher(head, { store, prompt, consumer }));
  const messages = projection.projectProviderMessages([{ role: "user", content }]);
  return [...(split ? projectWorkerDecisionEvidence(messages, call) : messages)];
}

function render(f: Fixture, messages: ChatMessage[], id = f.request.requestId) {
  return projectBoundCheckpoints(messages, id);
}

test.each([false, true])("adding verified write paths preserves checkpoint identity, split=%s", async split => {
  const f = await fixture();
  const head = f.followUpHead!;
  const sidecar = readSuperWorkerCompactionSidecar(bindSuperWorkerCompactionSources({}, head, head.state.activeCallId!))!;
  const messages = handoff(f, split);
  const executionId = head.state.capabilityExecutions.at(-1)!.executionId;
  const writes = visibleDependencyWrites(messages, sidecar);
  const enriched = [...writes.render(new Map([[executionId, { paths: ["comparison.txt"], omitted: 0 }]]))];
  const before = JSON.stringify(enriched);
  expect(before).toContain("comparison.txt");
  const delivered = render(f, enriched);
  const [source, owner] = roots(delivered);
  expect(source.semanticCheckpointReference.ownerResultRef).toBe(owner.resultRef);
  expect(source).not.toHaveProperty("semanticCheckpoints");
  expect(JSON.stringify(delivered)).toContain("comparison.txt");
  const { semanticCheckpointReference, ...rest } = source;
  const { semanticCheckpoints } = owner.evidence.dependencyResults[0];
  expect(semanticCheckpointReference.resultRef).toBe(source.resultRef);
  expect([{ ...rest, semanticCheckpoints }, owner]).toEqual(roots(enriched));
  expect(JSON.stringify(enriched)).toBe(before);
  expect(render(f, messages)).toEqual(render(f, [...writes.render(new Map())]));
  expect(JSON.stringify(render(f, messages))).not.toContain("comparison.txt");
});

test("a direct checkpoint that comes last still supplies the nested copy without changing its digest sources", async () => {
  const f = await fixture();
  const [assignment, direct, report] = handoff(f, true);
  if (!assignment || !direct || !report) throw new Error("Expected the split Worker reports.");
  const input = [assignment, report, direct];
  const [earlier, full] = roots(render(f, input));
  const dependency = earlier.evidence.dependencyResults[0];
  expect(dependency.semanticCheckpointReference).toEqual({
    ownerResultRef: full.resultRef, resultRef: full.resultRef,
    scopeId: full.semanticCheckpoints[0].scopeId, sourceRevision: full.semanticCheckpoints[0].sourceRevision,
  });
  expect(dependency).not.toHaveProperty("semanticCheckpoints");
  expect(full).toEqual(roots(input)[1]);
  expect(render(f, input)[2]).toBe(direct);
});

test("use only unique, intact owners from the same request and projection", async () => {
  const f = await fixture();
  const original = handoff(f, true);
  expect(original).toHaveLength(3);
  const [assignment, first, last] = original;
  if (!assignment || !first || last?.role !== "user") throw new Error("Expected the split Worker reports.");
  expect(roots(render(f, original))[0].semanticCheckpointReference).toBeDefined();
  expect(render(f, original, "other-request")).toBe(original);
  for (const input of [
    [assignment, first], [assignment, last], [assignment, first, { ...last }],
    [assignment, first, handoff(f, true)[2]!], [...original, { ...last }], [...original, { ...first }],
    [...original, { ...last, content: "  " + last.content }],
    [...original, { ...last, content: JSON.stringify({ kind: "runtime_worker_result_assignment",
      dependencyResults: JSON.parse(last.content).dependencyResults }) }],
    [...original, { ...last, content: "Canonical runtime context:\n" + JSON.stringify({ worker: {},
      dependencyResults: JSON.parse(last.content).dependencyResults }) }],
    handoff(f, true, true),
  ]) {
    expect(render(f, input)).toBe(input);
  }
});

test("the same compacted fingerprint is insufficient when the stored checkpoint has changed", async () => {
  const f = await workerReportCheckpointDigestFixture(undefined, "own", false, "compacted");
  const input = handoff(f, false);
  const [first] = roots(input);
  expect(roots(render(f, input))[0].semanticCheckpointReference).toBeDefined();
  const store = f.request.contextCompactionStore!;
  const checkpoint = store.get(first.semanticCheckpoints[0].scopeId)!;
  store.commit({ ...checkpoint, continuation: { ...checkpoint.continuation, currentState: "Revised account." } });
  expect(render(f, input)).toBe(input);
});

test("a Supervisor keeps each report independent when the original digest owner drops out", async () => {
  const f = await fixture();
  const { requestId, contextCompactionStore: store, prompt } = f.request;
  const projection = createSuperResultHandoffProjection(f.head, f.supervisor, () => undefined,
    undefined, undefined, createStoredCheckpointMatcher(f.head, { store: store!, prompt, consumer: "supervisor.decision" }));
  const missing = f.originalChildren.filter(m => JSON.parse(m.content).resultRef !== f.firstResult.resultRef);
  const messages = [...projection.projectProviderMessages(missing)];
  const delivered = projectBoundCheckpoints(messages, requestId);
  expect(roots(delivered)).toHaveLength(2);
  const visible = JSON.stringify(roots(delivered));
  expect(visible).not.toContain("digestReference");
  expect(visible).not.toContain("OMITTED_SOURCE_PAYLOAD_");
  for (const { digest } of f.digests) expect(visible).toContain(digest);
});
