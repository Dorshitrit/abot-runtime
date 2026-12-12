import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { intermediateCheckpointFixture } from "./support/execution-intermediate-checkpoint-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

test("EA recovers the 17th source after both standalone size repairs and admits the complete 18-source decision", async () => {
  const f = await intermediateCheckpointFixture();
  await expect(f.run()).resolves.toMatchObject({ decision: { action: "respond" } });
  const refs = f.inventory.map(source => source.sourceRef);
  expect(f.folds).toEqual([[refs[16]], [refs[16]], [refs[16]], [refs[17]]]);
  expect(f.standalone.slice(0, 3)).toEqual([10_322, 10_023, 9878]);
  expect(f.standalone.at(-1)).toBeLessThanOrEqual(9600);
  expect(f.rescues).toEqual([refs[6]]);
  expect(f.survivor()).toBe(f.fact(6));
  const checkpoint = f.store.get(f.scopeId)!;
  expect(checkpoint).toMatchObject({ requestId: f.prior.requestId, scopeId: f.scopeId,
    callId: f.prior.callId, objectiveFingerprint: f.prior.objectiveFingerprint, allowedConsumers: f.prior.allowedConsumers });
  expect(checkpoint.sourceDigests).toEqual(f.expectedDigests);
  expect(checkpoint.sourceRevision).toBeGreaterThan(f.prior.sourceRevision);
  expect(checkpoint.continuation).toEqual(f.continuation);
  expect(f.decisionCheckpoint()!.coveredSources).toEqual(checkpoint.sourceDigests);
  for (const source of f.inventory) expect(f.store.materializeSource(source.sourceRef, source.sourceFingerprint)).toEqual(source);
  expect(f.fullDecision).toContain(31_000);
  expect(f.fullDecision.at(-1)).toBe(25_000);
  expect(f.invoke.mock.calls.filter(([call]) => call.modelStep === "execution.decision")).toHaveLength(1);
});

test.each(["malformed", "fixed_floor", "no_progress", "aborted"] as const)(
  "an intermediate %s failure keeps the verified prior checkpoint and never advances to source 18", async mode => {
    const f = await intermediateCheckpointFixture(mode);
    if (mode === "aborted") await expect(f.run()).rejects.toBe(f.cancelled);
    else await expect(f.run()).rejects.toMatchObject({ name: "StructuredModelInvalidOutputError", repairAttempts: 2,
      issues: [expect.objectContaining({ code: mode === "malformed" ? "context_compaction_sources_invalid" : "context_compaction_checkpoint_tokens_exceeded" })] });
    const firstResult = f.inventory[16]!.sourceRef;
    expect(f.folds).toEqual([[firstResult], [firstResult], [firstResult]]);
    expect(f.rescues.length).toBe(mode === "aborted" || mode === "no_progress" ? 1 : 0);
    expect(f.store.get(f.scopeId)).toEqual(f.prior);
    expect(f.invoke.mock.calls.every(([call]) => call.modelStep === "context.compact")).toBe(true);
  },
);

test("a smaller decision cannot offset another consumer's growth, and a measured excerpt can still fit both", async () => {
  const f = await intermediateCheckpointFixture("consumer_degraded");
  await expect(f.run()).resolves.toMatchObject({ decision: { action: "respond" } });
  expect(f.responseCounts.slice(0, 3)).toEqual([7200, 1400, 7201]);
  expect(f.responseCounts.slice(3).every(count => count === 7200)).toBe(true);
  expect(f.rescues).toHaveLength(1);
  expect(f.survivor()).toContain(f.fact(6));
  expect(f.survivor()).toMatch(/ \[…\]$/u);
  expect(f.decisionCheckpoint()!.coveredSources).toHaveLength(18);
});

test("standalone recovery admits a shared checkpoint with a second profile using its own estimate", async () => {
  const f = await intermediateCheckpointFixture("estimated_response");
  await expect(f.run()).resolves.toMatchObject({ decision: { action: "respond" } });
  expect(f.responseCounts.length).toBeGreaterThanOrEqual(3);
  expect(f.responseCounts.every(count => count === undefined)).toBe(true);
  expect(f.rescues).toHaveLength(1);
  expect(f.decisionCheckpoint()!.coveredSources).toEqual(f.store.get(f.scopeId)!.sourceDigests);
});

test("the stricter tokenization can trigger intermediate recovery after the primary consumer already fits", async () => {
  const f = await intermediateCheckpointFixture("secondary_exceeded");
  await expect(f.run()).resolves.toMatchObject({ decision: { action: "respond" } });
  const tightenedLength = f.fact(6).length;
  // Each consumer counts the three ordinary attempts, the floor, and the tightened candidate exactly once.
  expect(f.standalone).toEqual([7322, 7023, 6878, 5001, 5000 + tightenedLength]);
  expect(f.responseCounts).toEqual([13_322, 13_023, 12_878, 11_001, 11_000 + tightenedLength]);
  expect(f.rescues).toHaveLength(1);
  expect(f.decisionCheckpoint()!.coveredSources).toHaveLength(18);
});

test("a smaller estimate cannot prove progress after an actual consumer measurement rejected the checkpoint", async () => {
  const f = await intermediateCheckpointFixture("lost_measurement");
  await expect(f.run()).rejects.toMatchObject({ name: "StructuredModelInvalidOutputError" });
  expect(f.standalone).toEqual([10_322, 10_023, 9878, 8001]);
  expect(f.rescues).toHaveLength(1);
  expect(f.lostMeasurement()).toBe(true);
  const firstResult = f.inventory[16]!.sourceRef;
  expect(f.folds).toEqual([[firstResult], [firstResult], [firstResult]]);
  expect(f.store.get(f.scopeId)).toEqual(f.prior);
  expect(f.invoke.mock.calls.every(([call]) => call.modelStep === "context.compact")).toBe(true);
});

test("a newly available provider count is incomparable to the second consumer's earlier estimate", async () => {
  const f = await intermediateCheckpointFixture("gained_measurement");
  await expect(f.run()).rejects.toMatchObject({ name: "StructuredModelInvalidOutputError" });
  expect(f.responseCounts).toEqual([undefined, undefined, 1200]);
  const firstResult = f.inventory[16]!.sourceRef;
  expect(f.folds).toEqual([[firstResult], [firstResult], [firstResult]]);
  expect(f.rescues).toHaveLength(1);
  expect(f.store.get(f.scopeId)).toEqual(f.prior);
});
