import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import * as checkpointMessages from "../context/semantic-compaction/checkpoint-message.js";
import { createCheckpointCapacityCheck } from "../context/semantic-compaction/consumer-checkpoint-budget.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS } from "../model/repair-prompts.js";
import { createSemanticCompactionSha256Fingerprint as hash, generateSemanticCompactionCandidateBatched,
  type SemanticCompactionCheckpoint } from "../context/semantic-compaction/index.js";
import { compactContinuation, readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";

const cut = { text: "", meta: { providerCompletionReason: "max_tokens" } };
const updateKind = "runtime_semantic_compaction_slice_update_v1";
const earlierSources = Array.from({ length: 5 }, (_, index) => {
  const content = `Verified observation ${index}`;
  return { sourceRef: `earlier-${index}`, content, sourceFingerprint: hash(content) };
});
const source = { sourceRef: "current", content: "א😀Bé", sourceFingerprint: hash("א😀Bé") };

function prepared(policy: "execution-agent-v1" | "supervisor-worker-v1" = "execution-agent-v1") {
  const fixture = semanticContractFixture({ policy });
  const previous: SemanticCompactionCheckpoint = {
    ...fixture.params.binding, scopeId: fixture.params.scopeId, sourceRevision: 0,
    kind: "runtime_semantic_compaction_checkpoint_v2", continuation: compactContinuation(),
    sourceDigests: earlierSources.map(({ sourceRef, sourceFingerprint }, index) =>
      ({ sourceRef, sourceFingerprint, digest: `Initial observation ${index}` })),
  };
  fixture.store.registerSources(earlierSources);
  fixture.store.commit(previous);
  const params = { ...fixture.params, previous, sources: [source] };
  return { ...fixture, params, previous };
}

type Invocation = Parameters<ReturnType<typeof prepared>["invoke"]>[0];

function envelope(input: Invocation) {
  const wire = readCompactionEnvelope(input.messages as Parameters<typeof readCompactionEnvelope>[0]);
  return wire as typeof wire & {
    sourceSlice?: { range: { startByte: number } };
    partialSourceFold?: { coveredThroughByte: number; sourceDigests: { sourceKey: string; digest: string }[] };
  };
}

function answer(sourceDigests: Record<string, string>, currentState = "Rolling facts") {
  return { text: JSON.stringify({ continuation: compactContinuation({ currentState }), sourceDigests }), meta: {} };
}

test("an exhausted EA range updates its actual slot and continuation, retaining the latest verified prefix", async () => {
  const fixture = prepared();
  const retained = Object.fromEntries(earlierSources.map((_, index) => [`source_${index}`, `Reconciled fact ${index}`]));
  const ranges: { start: number; end: number; content: string }[] = [];
  const deltaInputs: Invocation[] = [];
  const measuredCheckpoints = vi.spyOn(checkpointMessages, "buildCheckpointMessage");
  fixture.invoke.mockImplementation(async input => {
    const message = envelope(input);
    const slice = message.sourceSlice;
    if (!slice) return cut;
    const { startByte: start, endByteExclusive: end } = slice.range;
    if (start === 6 && message.kind !== updateKind) return cut;
    ranges.push({ start, end, content: slice.content });
    if (message.kind === updateKind) {
      deltaInputs.push(input);
      expect(slice.sourceKey).toBe("source_5");
      expect(input.format).toMatchObject({ schema: { properties: { sourceDigests: { required: ["source_5"] } } } });
      expect(message).not.toHaveProperty("previousCheckpoint");
      expect(message.previousContinuation?.currentState).toBe("Covered 6 bytes");
      expect(message.partialSourceFold).toMatchObject({ coveredThroughByte: 6,
        sourceDigests: [{ sourceKey: "source_5", digest: "Observed through 6" }] });
      return answer({ source_5: `Observed through ${end}` }, `Covered ${end} bytes`);
    }
    if (start === 7) {
      const slots = message.partialSourceFold!.sourceDigests;
      expect(slots.map(({ digest }) => digest)).toEqual([...Object.values(retained), "Observed through 7"]);
    }
    return answer({ ...retained, source_5: `Observed through ${end}` }, `Covered ${end} bytes`);
  });
  const candidate = await generateSemanticCompactionCandidateBatched(fixture.params);
  const merged = measuredCheckpoints.mock.calls.find(([checkpoint]) => checkpoint.continuation.currentState === "Covered 7 bytes")?.[0];
  measuredCheckpoints.mockRestore();
  expect(merged).toBeDefined();
  expect(Object.isFrozen(merged!.sourceDigests)).toBe(true);
  expect(deltaInputs).toHaveLength(1);
  expect(ranges.map(({ start, end }) => [start, end])).toEqual([[0, 6], [6, 7], [7, 9]]);
  expect(ranges.map(({ content }) => content).join("")).toBe(source.content);
  expect(candidate.sourceDigests).toEqual([
    ...fixture.previous.sourceDigests.map((digest, index) => ({ ...digest, digest: retained[`source_${index}`] })),
    { sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "Observed through 9" },
  ]);
  expect(candidate.continuation.currentState).toBe("Covered 9 bytes");
  expect(fixture.store.get(candidate.scopeId)).toEqual(fixture.previous);
});

test.each(["wrong slot", "extra slot", "cut"] as const)("a %s delta cannot replace earlier evidence or commit", async mode => {
  const fixture = prepared();
  let deltaCount = 0;
  fixture.invoke.mockImplementation(async input => {
    if (envelope(input).kind !== updateKind) return cut;
    deltaCount++;
    if (mode === "cut") return cut;
    return answer(mode === "wrong slot" ? { source_0: "Wrong" } : { source_5: "New", source_0: "Wrong" });
  });
  await expect(generateSemanticCompactionCandidateBatched(fixture.params))
    .rejects.toThrow(mode === "cut" ? "output_incomplete" : "invalid_context_compaction_output");
  expect(deltaCount).toBe(mode === "cut" ? 1 : 1 + STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS);
  expect(fixture.store.get(fixture.params.scopeId)).toEqual(fixture.previous);
});

test("capacity rescue of a merged slice sees only the consumed prefix and measures the whole consumer at EOF", async () => {
  const f = prepared();
  const held = Object.fromEntries(f.previous.sourceDigests.map(({ digest }, index) => [`source_${index}`, digest]));
  const verbose = "Observed input bytes ".repeat(20).trimEnd();
  const rescueInputs: string[] = [];
  f.invoke.mockImplementation(async input => {
    const wire = envelope(input);
    if (wire.kind === "runtime_semantic_compaction_digest_repair_v1") {
      const row = wire.newSources![0]!;
      expect(row.sourceKey).toBe("source_5");
      rescueInputs.push(row.content);
      return { text: JSON.stringify({ source_5: `Observed ${row.content}` }), meta: {} };
    }
    if (!wire.sourceSlice) return cut;
    if (wire.sourceSlice.range.startByte === 0) {
      if (wire.kind !== updateKind) return cut;
      return answer({ source_5: verbose }, "Covered prefix");
    }
    expect(wire.partialSourceFold?.sourceDigests.map(s => s.digest)).toEqual([...Object.values(held), "Observed א😀"]);
    return answer({ ...held, source_5: verbose }, "Covered entire source");
  });
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => {
    const original = (await count(input))!;
    const shown = envelope(input as Invocation);
    if (shown.kind !== "runtime_semantic_compaction_checkpoint_v2") return original;
    const checkpoint = JSON.parse((input.messages as ChatMessage[])[0]!.content);
    return { ...original, inputTokens: checkpoint.continuation.currentState === "Covered prefix" &&
      checkpoint.coveredSources.at(-1).digest === verbose ? 4900 : 900 };
  });
  const measured: string[] = [];
  const capacity = createCheckpointCapacityCheck("execution.decision", async messages => {
    const checkpoint = JSON.parse(messages[0]!.content);
    expect(checkpoint.continuation.currentState).toBe("Covered entire source");
    const current = checkpoint.coveredSources.at(-1).digest;
    measured.push(current);
    return assessRequestMessagesBudget({ messages, measuredInputTokens: current === verbose ? 26_749 : 26_690,
      budget: { contextWindowTokens: 32_000, outputReserveTokens: 4096, safetyReserveTokens: 1200, attachmentReserveTokens: 0 } });
  }, candidate => [checkpointMessages.buildCheckpointMessage(candidate)])!;
  const candidate = await generateSemanticCompactionCandidateBatched({ ...f.params, checkCheckpointCapacity: capacity.check });
  expect(rescueInputs).toEqual(["א😀", "א😀Bé"]);
  expect(measured).toEqual([verbose, verbose, ".", "Observed א😀Bé"]);
  expect(candidate.sourceDigests).toEqual([...f.previous.sourceDigests, {
    sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "Observed א😀Bé",
  }]);
  expect(f.store.get(candidate.scopeId)).toEqual(f.previous);
});

test("verified predecessor digests do not bring another objective's continuation into the recovery", async () => {
  const fixture = prepared();
  let updates = 0;
  fixture.invoke.mockImplementation(async input => {
    const message = envelope(input);
    if (message.kind === updateKind) {
      updates++;
      if (!message.partialSourceFold) expect(message).not.toHaveProperty("previousContinuation");
      return answer({ source_5: "New objective evidence" });
    }
    if (!message.sourceSlice || message.sourceSlice.range.startByte === 0) return cut;
    return answer(Object.fromEntries([...fixture.previous.sourceDigests.map((digest, i) => [`source_${i}`, digest.digest]),
      ["source_5", "Complete new objective evidence"]]));
  });
  const { previous, ...params } = fixture.params;
  const candidate = await generateSemanticCompactionCandidateBatched({ ...params, inheritedSourceDigests: previous.sourceDigests });
  expect(updates).toBe(1);
  expect(candidate.sourceDigests.slice(0, 5)).toEqual(previous.sourceDigests);
});

test("other policies keep their original incomplete-output terminal behavior", async () => {
  const fixture = prepared("supervisor-worker-v1");
  fixture.invoke.mockResolvedValue(cut);
  await expect(generateSemanticCompactionCandidateBatched(fixture.params)).rejects.toThrow("output_incomplete");
  expect(fixture.invoke.mock.calls.some(([input]) => envelope(input).kind === updateKind)).toBe(false);
});

test("cancelling during the halved range prevents the recovery model call", async () => {
  const fixture = prepared();
  const abort = new AbortController();
  fixture.invoke.mockImplementation(async input => {
    if (envelope(input).sourceSlice) abort.abort(new Error("cancelled during slice"));
    return cut;
  });
  await expect(generateSemanticCompactionCandidateBatched({
    ...fixture.params, request: { ...fixture.params.request, abortSignal: abort.signal },
  })).rejects.toThrow("cancelled during slice");
  expect(fixture.invoke.mock.calls.some(([input]) => envelope(input).kind === updateKind)).toBe(false);
  expect(fixture.store.get(fixture.params.scopeId)).toEqual(fixture.previous);
});

test("the measured checkpoint includes both retained digests and the new contribution", async () => {
  const fixture = prepared();
  fixture.invoke.mockImplementation(async input =>
    envelope(input).kind === updateKind ? answer({ source_5: "Contribution beyond the envelope" }) : cut);
  const counter = fixture.countInputTokens.getMockImplementation()!;
  let measured = false;
  fixture.countInputTokens.mockImplementation(async input => {
    const reading = (await counter(input))!;
    const message = readCompactionEnvelope(input.messages as Parameters<typeof readCompactionEnvelope>[0]);
    if (message.kind !== "runtime_semantic_compaction_checkpoint_v2") return reading;
    const { coveredSources } = JSON.parse((input.messages as ChatMessage[])[0]!.content);
    expect(coveredSources.map((row: { sourceRef: string }) => row.sourceRef)).toEqual([
      ...fixture.previous.sourceDigests.map(row => row.sourceRef), source.sourceRef,
    ]);
    if (coveredSources.at(-1)!.digest === "Contribution beyond the envelope") {
      expect(coveredSources).toEqual([...fixture.previous.sourceDigests,
        { sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "Contribution beyond the envelope" }]);
      measured = true;
    }
    return { ...reading, inputTokens: 5_000 };
  });
  await expect(generateSemanticCompactionCandidateBatched(fixture.params)).rejects.toThrow("invalid_context_compaction_output");
  expect(measured).toBe(true);
  expect(fixture.store.get(fixture.params.scopeId)).toEqual(fixture.previous);
});

test("recovery refuses to carry an unregistered prior source", async () => {
  const fixture = prepared();
  fixture.invoke.mockResolvedValue(cut);
  const previous = { ...fixture.previous, sourceDigests: fixture.previous.sourceDigests.map((digest, index) =>
    index === 0 ? { ...digest, sourceRef: "unregistered" } : digest) };
  await expect(generateSemanticCompactionCandidateBatched({ ...fixture.params, previous }))
    .rejects.toThrow("context_compaction_source_binding_required");
  expect(fixture.invoke.mock.calls.some(([input]) => envelope(input).kind === updateKind)).toBe(false);
});

test("a single UTF-8 boundary that has never been halved preserves the original cut error", async () => {
  const fixture = prepared();
  const tiny = { sourceRef: "single-boundary", content: "😀", sourceFingerprint: hash("😀") };
  const count = fixture.countInputTokens.getMockImplementation()!;
  fixture.countInputTokens.mockImplementation(async input => {
    const shown = readCompactionEnvelope(input.messages as Parameters<typeof readCompactionEnvelope>[0]);
    const measured = (await count(input))!;
    return shown.newSources ? { ...measured, inputTokens: 14_000 } : measured;
  });
  fixture.invoke.mockResolvedValue(cut);
  await expect(generateSemanticCompactionCandidateBatched({ ...fixture.params, sources: [tiny] }))
    .rejects.toThrow("output_incomplete");
  expect(fixture.invoke.mock.calls.map(([input]) => envelope(input).kind))
    .toEqual(["runtime_semantic_compaction_slice_input_v1"]);
});
