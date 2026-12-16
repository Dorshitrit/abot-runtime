import { expect, test } from "vitest";
import { bindOperationSupervisionEvidenceMessage } from "../context/operation-supervision-evidence-binding.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import type { SemanticCompactionCheckpoint } from "../context/semantic-compaction/contracts.js";
import { bindRetainedCheckpointIndex, projectRetainedCheckpointIndex, searchRetainedSummaryRefs } from "../steps/execution-agent/retained-checkpoint-index.js";
import { buildRetainedRangeManifest } from "../steps/execution-agent/result-range-manifest.js";
import { activeEvidenceCall, createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

async function fixture() {
  const { ledger } = await createControlsEvidenceFixture();
  const head = ledger.current();
  const call = activeEvidenceCall(head);
  const sourceDigests = ["pinned", "explicit", "by-id", "searchable", "other"].map(id => ({
    sourceRef: `tool-result:${id}`, sourceFingerprint: `hash-${id}`, digest: `evidence for ${id}`,
  }));
  const checkpoint: SemanticCompactionCheckpoint = {
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: head.state.requestId, scopeId: "compacted",
    callId: call.callId, roleId: call.roleId, sourceRevision: head.revision, allowedConsumers: ["execution.decision"],
    currentRequestFingerprint: "request", contextLane: "role_continuation", objectiveFingerprint: "objective",
    sourceDigests, continuation: compactContinuation({ evidenceRefs: ["tool-result:explicit", "by-id"] }),
  };
  const carrier = buildCheckpointMessage(checkpoint);
  const searchable = new Map(sourceDigests.slice(0, -1).map(row => [row.sourceRef, row.sourceFingerprint]));
  const evidence = { kind: "compacted_capability_result_reference", scopeId: checkpoint.scopeId,
    sourceRef: sourceDigests[0]!.sourceRef, sourceFingerprint: sourceDigests[0]!.sourceFingerprint };
  function supervision(projected: typeof evidence) {
    return bindOperationSupervisionEvidenceMessage(head, call, JSON.stringify({
      kind: "runtime_operation_supervision_evidence_v1", entries: [{ evidence: projected }],
    }), []);
  }
  return { checkpoint, carrier, searchable, evidence, supervision };
}

test("omits recoverable digests while preserving continuation, exact supervision joins and unrelated evidence", async () => {
  const { checkpoint, carrier, searchable, evidence, supervision } = await fixture();
  const before = JSON.parse(carrier.content);
  const shortened = { ...before, coveredSources: before.coveredSources.map((row: { digest: string }) => ({ ...row, digest: "excerpt" })) };
  const candidate = { role: "user" as const, content: JSON.stringify(shortened) };
  const projected = projectRetainedCheckpointIndex(candidate, checkpoint, searchable, [supervision(evidence)]);
  expect(JSON.parse(projected.content)).toEqual({ ...shortened, coveredSources: [
    shortened.coveredSources[0], shortened.coveredSources[1], shortened.coveredSources[2], shortened.coveredSources[4],
  ] });
  expect(checkpoint.sourceDigests).toEqual(before.coveredSources);
  expect(buildCheckpointMessage(checkpoint)).toEqual(carrier);
});

test("unbound supervision text and mismatched identities cannot pin rows", async () => {
  const { checkpoint, carrier, searchable, evidence, supervision } = await fixture();
  const unbound = { ...supervision(evidence) };
  const visible = JSON.parse(projectRetainedCheckpointIndex(carrier, checkpoint, searchable, [
    unbound, supervision({ ...evidence, scopeId: "different" }), supervision({ ...evidence, sourceFingerprint: "other" }),
  ]).content);
  expect(visible.coveredSources).toEqual([checkpoint.sourceDigests[1], checkpoint.sourceDigests[2], checkpoint.sourceDigests[4]]);
});

test("leaves the original carrier intact without verified searchable digests", async () => {
  const { checkpoint, carrier, searchable } = await fixture();
  const changed = { ...checkpoint, sourceDigests: [...checkpoint.sourceDigests].reverse() };
  expect(projectRetainedCheckpointIndex(carrier, changed, searchable, [])).toBe(carrier);
  expect(projectRetainedCheckpointIndex(carrier, checkpoint, new Map([["tool-result:pinned", "different"]]), [])).toBe(carrier);
});

test("literal summary discovery returns only bounded references joined to the active catalog and checkpoint", async () => {
  const { checkpoint } = await fixture();
  const sources = Array.from({ length: 32 }, (_, index) => ({
    resultRef: `ref-${index}`, capabilityId: "a-tool", executionId: `execution-${index}`,
    channels: [{ field: "stderr" as const, shown: 0, total: 21, lineCount: 1 }],
  }));
  const digests = sources.map((source, index) => ({
    sourceRef: "tool-result:" + source.executionId, sourceFingerprint: `hash-${index}`,
    digest: index === 0 ? "oddity in receipt" : "common receipt",
  }));
  const boundCheckpoint = { ...checkpoint, sourceDigests: digests };
  const fingerprint = new Map(digests.map(row => [row.sourceRef, row.sourceFingerprint]));
  fingerprint.set(digests[1]!.sourceRef, "different");
  const { message, hidesSources } = buildRetainedRangeManifest(sources, 4_096)!;
  expect(hidesSources).toBe(true);
  expect(message.content).not.toContain('"ref-0"');
  const input = [message, buildCheckpointMessage(boundCheckpoint)];
  const none = { resultRefs: [], truncated: false };
  expect(searchRetainedSummaryRefs(message, "oddity")).toEqual(none);
  bindRetainedCheckpointIndex({ message, passive: false }, boundCheckpoint, fingerprint, input);
  expect(searchRetainedSummaryRefs(message, "oddity")).toEqual({ resultRefs: ["ref-0"], truncated: false });
  expect(searchRetainedSummaryRefs(message, ["oddity", "missing", "in receipt"])).toEqual({
    resultRefs: ["ref-0"], matches: [{ resultRef: "ref-0", queryIndexes: [0, 2] }], truncated: false,
  });
  expect(searchRetainedSummaryRefs(message, "Oddity")).toEqual(none);
  expect(searchRetainedSummaryRefs({ ...message }, "oddity")).toEqual(none);
  expect(searchRetainedSummaryRefs(message, "")).toEqual(none);
  const common = searchRetainedSummaryRefs(message, "common");
  expect(common.truncated).toBe(true);
  expect(common.resultRefs).toHaveLength(8);
  expect(common.resultRefs).not.toContain("ref-1");
  const indexed = bindRetainedCheckpointIndex({ message, passive: false, useNoteIds: true }, boundCheckpoint, fingerprint, input);
  expect(indexed!.message.content).not.toContain("common receipt");
  expect(searchRetainedSummaryRefs(message, "oddity")).toEqual({ resultRefs: ["ref-0"], truncated: false });
  bindRetainedCheckpointIndex({ message, passive: true }, boundCheckpoint, fingerprint, input);
  expect(searchRetainedSummaryRefs(message, "oddity")).toEqual(none);
});
