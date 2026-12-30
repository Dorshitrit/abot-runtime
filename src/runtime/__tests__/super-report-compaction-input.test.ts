import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createPolicyModelStepCompactionController } from "../context/super-compaction/routing.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS } from "../orchestration/worker-capabilities/index.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { dependencyResultCompactionFixture, DEPENDENCY_BODY_MARKER } from "./support/dependency-result-compaction-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("SUPER compacts an observation once for a new Worker, keeping the assessment only in the original", async () => {
  const f = await dependencyResultCompactionFixture({ retainWorkerReportBinding: true });
  const configuration = projectSuperCompactionConfiguration({
    runnerConfig: { ...f.request.runnerConfig, steps: {
      ...f.request.runnerConfig.steps, "context.compact": { timeoutMs: 20_000 },
    } },
    modelPolicy: f.request.modelPolicy,
  }, f.policy.authority);
  const request = deriveTestRequestExecutionScope(f.request, { ...configuration, contextCompactionStore: f.store });
  const slices = new Map<string, string>();
  f.invoke.mockImplementation(async input => {
    const envelope = JSON.parse((input.messages as readonly ChatMessage[]).at(-1)!.content);
    const { sourceRef, content } = (envelope.baseCapsule ?? envelope).sourceSlice;
    slices.set(sourceRef, content);
    const continuation = "Recorded the observation.";
    if (input.modelStep === "super.compact.continuation") return { text: continuation, meta: {} };
    expect(input.modelStep).toBe("super.compact.whole_source");
    return { text: JSON.stringify({ digest: "Source " + sourceRef, continuation }), meta: {} };
  });
  const controller = createPolicyModelStepCompactionController(request, {
    call: f.call, sourceRevision: f.head.revision, scopeId: f.scopeId,
    requireSuperWorkerSources: true, superWorkerCompaction: f.sidecar, consumer: "worker.decision",
    allowedConsumers: WORKER_CAPABILITY_CONTEXT_COMPACTION_ALLOWED_CONSUMERS,
  }, f.policy.authority);
  const prepared = await controller.getStages()[0]!.prepare(f.messages);
  if (prepared.kind !== "prepared") throw new Error("Expected a compacted assignment");
  prepared.preparation.commit();
  const direct = f.sidecar.sources.find(s => s.sourceRef === "capability-execution-1")!;
  const dependency = f.sidecar.sources.find(s => s.sourceRef === "dependency-result:" + f.selected.resultRef)!;
  expect(slices.get(direct.sourceRef)).toContain(DEPENDENCY_BODY_MARKER);
  const projected = JSON.parse(JSON.parse(slices.get(dependency.sourceRef)!).summary);
  const original = JSON.parse(f.selected.summary);
  expect(original.assessment.established).toBeTruthy();
  expect(projected).not.toHaveProperty("assessment");
  expect(projected).not.toHaveProperty("modelFindings");
  expect(projected.executionOutcomes).toEqual(original.executionOutcomes);
  expect([...slices.values()].filter(text => text.includes(DEPENDENCY_BODY_MARKER))).toHaveLength(1);
  expect(projected.evidence.requestToolResults.results).toEqual([{
    executionId: direct.sourceRef, callId: f.selected.producerCallId, sourceFingerprint: direct.sourceFingerprint,
  }]);
  const restored = restoreRequestContextCompaction(JSON.parse(JSON.stringify(captureRequestContextCompaction(f.store))));
  for (const source of [direct, dependency]) {
    expect(restored.materializeSource(source.sourceRef, source.sourceFingerprint)).toEqual(source);
    expect(restored.get(f.scopeId)!.sourceDigests).toContainEqual(expect.objectContaining({
      sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint,
    }));
  }
});

test("the current batch must include the exact observation independently of order or earlier projections", async () => {
  const f = await dependencyResultCompactionFixture({ retainWorkerReportBinding: true });
  const handoff = createSuperResultHandoffProjection(f.head, f.call, () => undefined);
  const direct = f.sidecar.sources.find(s => s.sourceRef === "capability-execution-1")!;
  const report = f.sidecar.sources.find(s => s.sourceRef === "dependency-result:" + f.selected.resultRef)!;
  const render = handoff.forCompaction([report, direct]);
  expect(render(report).content).not.toContain(DEPENDENCY_BODY_MARKER);
  expect(render(direct)).toBe(direct);
  const standalone = handoff.forCompaction([report])(report);
  const visible = JSON.parse(JSON.parse(standalone.content).summary);
  expect(visible).not.toHaveProperty("assessment");
  expect(visible.evidence).toEqual(JSON.parse(f.selected.summary).evidence);
  expect(standalone.content).toContain(DEPENDENCY_BODY_MARKER);
  expect(handoff.forCompaction([direct])(report)).toBe(report);
  const content = direct.content.replace(DEPENDENCY_BODY_MARKER, "a different observation");
  const different = { ...direct, content, sourceFingerprint: hash(content) };
  expect(handoff.forCompaction([different, report])(report)).toEqual(standalone);
  expect(handoff.forCompaction([{ ...direct, sourceRef: "another-execution" }, report])(report)).toEqual(standalone);
});

test("an unbound report is never rewritten, even if its text looks like a Worker report", async () => {
  const f = await dependencyResultCompactionFixture();
  const handoff = createSuperResultHandoffProjection(f.head, f.call, () => undefined);
  const report = f.sidecar.sources.find(s => s.sourceRef === "dependency-result:" + f.selected.resultRef)!;
  expect(f.selected.workerReportBinding).toBeUndefined();
  expect(handoff.forCompaction(f.sidecar.sources)(report)).toBe(report);
});
