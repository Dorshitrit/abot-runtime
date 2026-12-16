import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { WorkerSettledCapabilityResult } from "../orchestration/worker-capabilities/contracts.js";
import { projectCheckpointMessages } from "../context/model-step-compaction-projection.js";
import { projectRequestToolResultsCheckpointMessage } from "../context/request-tool-results-checkpoint.js";
import {
  buildCompactedRequestToolResultsMessage,
  buildRequestToolResultsMessage,
} from "../context/request-tool-results.js";
import {
  createSemanticCompactionSha256Fingerprint as hash,
  type SemanticCompactionSource,
} from "../context/semantic-compaction/contracts.js";
import {
  captureRequestContextCompaction,
  restoreRequestContextCompaction,
} from "../context/semantic-compaction/snapshot.js";
import {
  compactedSourceFixture,
  settledSource,
} from "./support/compacted-execution-source-fixture.js";

const FULL_OUTPUT =
  "COVERED_SOURCE_BODY:" + "exact source detail ".repeat(500);
type Projection = "checkpoint" | "direct";

function fixture(summary?: string, generic = false) {
  const original = settledSource();
  if (original.adapterResult?.kind !== "registered_tool_execution_result_v1")
    throw new Error("expected_registered_result");
  const result: WorkerSettledCapabilityResult = {
    ...original,
    ...(generic && summary ? { assessment: { content: summary } } : {}),
    adapterResult: generic
      ? {
          kind: "generic_capability_result_v1",
          authority: "capability_adapter",
          status: "executed",
          ok: true,
          payload: { content: FULL_OUTPUT },
        }
      : {
          ...original.adapterResult,
          result: { ...original.adapterResult.result, content: FULL_OUTPUT, ...(summary ? { summary } : {}) },
        },
  };
  const view = { sourceRevision: 7, results: [result] };
  const message = buildRequestToolResultsMessage(view);
  const content = JSON.stringify(JSON.parse(message.content).results[0]);
  const source: SemanticCompactionSource = {
    sourceRef: result.executionId,
    sourceFingerprint: hash(content),
    content,
  };
  const f = compactedSourceFixture([result], {}, [source]);
  const sources = new Map([[source.sourceRef, source]]);
  const project = (mode: Projection) =>
    mode === "direct"
      ? buildCompactedRequestToolResultsMessage(view, f.checkpoint)
      : projectRequestToolResultsCheckpointMessage(
          message,
          f.checkpoint,
          sources,
        )!;
  return { ...f, source, sources, result, view, message, project };
}

function covered(message: ChatMessage) {
  return JSON.parse(message.content).semanticCheckpoint.coveredResults[0];
}

test.each(["checkpoint", "direct"] as const)(
  "%s keeps only receipt metadata for covered results without changing canonical source bytes",
  (mode) => {
    const f = fixture();
    const before = JSON.stringify({
      result: f.result,
      source: f.source,
      checkpoint: f.checkpoint,
    });
    const projected = f.project(mode);
    expect(projected.content).not.toContain(FULL_OUTPUT);
    expect(covered(projected)).toMatchObject({
      executionId: f.result.executionId,
      callId: f.result.callId,
      outcome: f.result.outcome,
      observedEffect: f.result.observedEffect,
      sourceFingerprint: f.source.sourceFingerprint,
    });
    expect(covered(projected)).not.toHaveProperty("adapterResult");
    expect(covered(projected)).not.toHaveProperty("content");
    expect(covered(projected)).not.toHaveProperty("summary");
    expect(JSON.parse(projected.content).results).toEqual([]);
    expect(
      JSON.stringify({
        result: f.result,
        source: f.source,
        checkpoint: f.checkpoint,
      }),
    ).toBe(before);
  },
);

test.each(["checkpoint", "direct"] as const)(
  "%s retains separate producer summaries and runtime assessments",
  (mode) => {
    for (const summary of ["Independent outcome detail.", "Finding ", "Finding\n"]) {
      const f = fixture(summary);
      expect(covered(f.project(mode)).summary).toBe(summary);
      expect(JSON.parse(f.source.content)).not.toHaveProperty("summary");
    }
    const generic = fixture("Runtime detail.", true);
    expect(covered(generic.project(mode)).assessment).toEqual({ content: "Runtime detail." });
    expect(generic.project(mode).content).not.toContain(FULL_OUTPUT);
  },
);

test.each(["request", "payload"])("%s projects trusted producer findings for new and previously covered receipts", (carrier) => {
  const f = fixture("Original finding.");
  const prefix = carrier === "payload" ? "Canonical runtime context:\n" : "";
  const packet = JSON.parse(f.message.content);
  const body = carrier === "payload" ? { settledCapabilityResults: packet.results } : packet;
  const project = (value: unknown) => {
    const [projected] = projectCheckpointMessages(
      [{ role: "user", content: prefix + JSON.stringify(value) }],
      f.checkpoint.scopeId, f.checkpoint, f.sources,
    );
    return JSON.parse(projected!.content.slice(prefix.length));
  };
  packet.results[0].adapterResult.result.summary = "Tampered finding.";
  packet.results[0].assessment = { content: "Tampered runtime data." };
  const first = project(body);
  const [receipt] = first.semanticCheckpoint.coveredResults;
  expect(receipt.summary).toBe("Original finding.");
  expect(receipt).not.toHaveProperty("assessment");
  receipt.summary = "Tampered after compaction.";
  receipt.assessment = { content: "Tampered again." };
  const restored = project(first);
  expect(restored.semanticCheckpoint.coveredResults[0].summary).toBe("Original finding.");
  expect(JSON.stringify(restored)).not.toContain("Tampered");
  expect(project(restored)).toEqual(restored);
});

test("restricted or superseded receipts never regain producer-only text from a full source override", () => {
  const f = fixture("Private producer text.");
  for (const crossCall of [true, false]) {
    const packet = JSON.parse(f.message.content);
    const row = packet.results[0];
    delete row.adapterResult;
    row.summary = "Restricted finding.";
    if (!crossCall) row.summaryProjection = "superseded_target_evidence";
    const checkpoint = crossCall ? { ...f.checkpoint, callId: "another-call" } : f.checkpoint;
    const first = projectRequestToolResultsCheckpointMessage(
      { role: "user", content: JSON.stringify(packet) }, checkpoint, f.sources,
    )!;
    const again = projectRequestToolResultsCheckpointMessage(first, checkpoint, f.sources)!;
    for (const projected of [first, again]) {
      expect(covered(projected).summary).toBe("Restricted finding.");
      expect(projected.content).not.toContain("Private producer text.");
    }
  }
});

test("previous covered receipts normalize from restored exact sources and remain idempotent", () => {
  const f = fixture();
  const packet = JSON.parse(f.project("checkpoint").content);
  packet.semanticCheckpoint.coveredResults[0].summary = FULL_OUTPUT;
  const previous: ChatMessage = {
    role: "user",
    content: JSON.stringify(packet),
  };
  const snapshot = JSON.parse(
    JSON.stringify(captureRequestContextCompaction(f.store)),
  );
  const restored = restoreRequestContextCompaction(snapshot);
  const checkpoint = restored.get(f.checkpoint.scopeId)!;
  const source = restored.materializeSource(
    f.source.sourceRef,
    f.source.sourceFingerprint,
  )!;
  const sources = new Map([[source.sourceRef, source]]);
  const projected = projectRequestToolResultsCheckpointMessage(
    previous,
    checkpoint,
    sources,
  )!;
  expect(projected.content).not.toContain(FULL_OUTPUT);
  expect(
    projectRequestToolResultsCheckpointMessage(projected, checkpoint, sources),
  ).toEqual(projected);
  expect(
    restored.materializeSource(source.sourceRef, source.sourceFingerprint),
  ).toEqual(f.source);
  expect(restored.get(checkpoint.scopeId)).toEqual(f.checkpoint);
});

test("prior receipts without matching canonical bytes keep their summary", () => {
  const f = fixture();
  const packet = JSON.parse(f.project("checkpoint").content);
  packet.semanticCheckpoint.coveredResults[0].summary = FULL_OUTPUT;
  const previous: ChatMessage = {
    role: "user",
    content: JSON.stringify(packet),
  };
  for (const sources of [
    new Map<string, SemanticCompactionSource>(),
    new Map([
      [f.source.sourceRef, { ...f.source, sourceFingerprint: hash("stale") }],
    ]),
  ]) {
    const projected = projectRequestToolResultsCheckpointMessage(
      previous,
      f.checkpoint,
      sources,
    )!;
    expect(covered(projected).summary).toBe(FULL_OUTPUT);
  }
});

test("without a SUPER binding, checkpoint projection preserves uncovered results and field order", () => {
  const f = fixture();
  const checkpoint = { ...f.checkpoint, sourceDigests: [] };
  const projected = projectRequestToolResultsCheckpointMessage(
    f.message,
    checkpoint,
    f.sources,
  )!;
  const record = JSON.parse(projected.content);
  expect(Object.keys(record).slice(-2)).toEqual(["results", "semanticCheckpoint"]);
  expect(record.results).toEqual(
    JSON.parse(f.message.content).results,
  );
  expect(record.semanticCheckpoint.coveredResults).toEqual([]);
});

test.each(["checkpoint", "direct"] as const)(
  "%s still rejects a mismatched covered source before returning a projection",
  (mode) => {
    const f = fixture();
    const checkpoint = {
      ...f.checkpoint,
      sourceDigests: f.checkpoint.sourceDigests.map((source) => ({
        ...source,
        sourceFingerprint: hash("different source"),
      })),
    };
    expect(() =>
      mode === "direct"
        ? buildCompactedRequestToolResultsMessage(f.view, checkpoint)
        : projectRequestToolResultsCheckpointMessage(
            f.message,
            checkpoint,
            f.sources,
          ),
    ).toThrow(
      mode === "direct"
        ? "request_tool_results_compaction_fingerprint_mismatch"
        : "context_compaction_source_identity_conflict",
    );
  },
);
