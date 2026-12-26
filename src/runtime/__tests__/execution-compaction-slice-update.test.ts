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
const sliceInputCapacity = 16_000 - 2_048 - 500;
const earlierSources = Array.from({ length: 5 }, (_, index) => {
  const content = `Verified observation ${index}`;
  return { sourceRef: `earlier-${index}`, content, sourceFingerprint: hash(content) };
});
const source = { sourceRef: "current", content: "א😀Bé", sourceFingerprint: hash("א😀Bé") };

function prepared(
  policy: "execution-agent-v1" | "supervisor-worker-v1" = "execution-agent-v1",
  priorDigest = "Initial observation",
) {
  const fixture = semanticContractFixture({ policy });
  const previous: SemanticCompactionCheckpoint = {
    ...fixture.params.binding, scopeId: fixture.params.scopeId, sourceRevision: 0,
    kind: "runtime_semantic_compaction_checkpoint_v2", continuation: compactContinuation(),
    sourceDigests: earlierSources.map(({ sourceRef, sourceFingerprint }, index) =>
      ({ sourceRef, sourceFingerprint, digest: `${priorDigest} ${index}` })),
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

test("cut EA inputs halve the range once and carry only the current digest across slices", async () => {
  const fixture = prepared();
  const ranges: { start: number; end: number; content: string }[] = [];
  const attempts: number[][] = [];
  const measuredCheckpoints = vi.spyOn(checkpointMessages, "buildCheckpointMessage");
  fixture.invoke.mockImplementation(async input => {
    const message = envelope(input);
    const slice = message.sourceSlice;
    expect(input.format).toMatchObject({ schema: { properties: { sourceDigests: { required: ["source_5"] } } } });
    expect(message).not.toHaveProperty("previousCheckpoint");
    expect(message).not.toHaveProperty("previousSourceDigests");
    if (!slice) {
      expect(message.newSources).toMatchObject([{ sourceKey: "source_5", content: source.content }]);
      expect(message.previousContinuation).toEqual(fixture.previous.continuation);
      return cut;
    }
    const { startByte: start, endByteExclusive: end } = slice.range;
    attempts.push([start, end]);
    expect(message.kind).toBe(updateKind);
    expect(slice.sourceKey).toBe("source_5");
    if (start === 0) {
      expect(message.previousContinuation).toEqual(fixture.previous.continuation);
      expect(message.partialSourceFold).toBeUndefined();
    } else {
      expect(message.previousContinuation?.currentState).toBe(`Covered ${start} bytes`);
      expect(message.partialSourceFold).toMatchObject({ coveredThroughByte: start,
        sourceDigests: [{ sourceKey: "source_5", digest: `Observed through ${start}` }] });
    }
    if (start === 6 && end === 9) return cut;
    ranges.push({ start, end, content: slice.content });
    return answer({ source_5: `Observed through ${end}` }, `Covered ${end} bytes`);
  });
  const candidate = await generateSemanticCompactionCandidateBatched(fixture.params);
  const merged = measuredCheckpoints.mock.calls.find(([checkpoint]) => checkpoint.continuation.currentState === "Covered 7 bytes")?.[0];
  measuredCheckpoints.mockRestore();
  expect(merged).toBeDefined();
  expect(Object.isFrozen(merged!.sourceDigests)).toBe(true);
  expect(merged!.sourceDigests.slice(0, -1)).toEqual(fixture.previous.sourceDigests);
  expect(fixture.invoke).toHaveBeenCalledTimes(5);
  expect(attempts).toEqual([[0, 6], [6, 9], [6, 7], [7, 9]]);
  expect(ranges.map(({ start, end }) => [start, end])).toEqual([[0, 6], [6, 7], [7, 9]]);
  expect(ranges.map(({ content }) => content).join("")).toBe(source.content);
  expect(candidate.sourceDigests).toEqual([
    ...fixture.previous.sourceDigests,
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
  expect(fixture.invoke).toHaveBeenCalledTimes(1 + deltaCount);
  expect(fixture.store.get(fixture.params.scopeId)).toEqual(fixture.previous);
});

test("capacity rescue keeps longer prior digests, uses only consumed bytes and measures the whole consumer at EOF", async () => {
  const verbose = "Observed input bytes ".repeat(20).trimEnd();
  const f = prepared("execution-agent-v1", `Previous ${verbose}`);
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
    expect(wire.kind).toBe(updateKind);
    if (wire.sourceSlice.range.startByte === 0) {
      return answer({ source_5: verbose }, "Covered prefix");
    }
    expect(wire.partialSourceFold?.sourceDigests).toMatchObject([{ sourceKey: "source_5", digest: "Observed א😀" }]);
    return answer({ source_5: verbose }, "Covered entire source");
  });
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => {
    const original = (await count(input))!;
    const shown = envelope(input as Invocation);
    if (shown.kind !== "runtime_semantic_compaction_checkpoint_v2") return original;
    const checkpoint = JSON.parse((input.messages as ChatMessage[])[0]!.content);
    return { ...original, inputTokens: checkpoint.continuation.currentState === "Covered prefix" &&
      checkpoint.coveredSources.at(-1).digest === verbose ? sliceInputCapacity + 1 : 900 };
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

test("an oversized intermediate slice shortens one verified prior digest once and keeps it through EOF", async () => {
  const f = prepared();
  const old = earlierSources[2]!;
  const verbose = old.content.repeat(30);
  const previous = { ...f.previous, sourceDigests: f.previous.sourceDigests.map((row, index) =>
    index === 2 ? { ...row, digest: verbose } : row) };
  f.store.commit(previous);
  const stored = f.store.get(previous.scopeId)!;
  const count = f.countInputTokens.getMockImplementation()!;
  let oversizedPrefix = false;
  f.countInputTokens.mockImplementation(async input => {
    const reading = (await count(input))!;
    if (envelope(input as Invocation).kind !== "runtime_semantic_compaction_checkpoint_v2") return reading;
    const { coveredSources } = JSON.parse((input.messages as ChatMessage[])[0]!.content);
    const oversized = coveredSources[2].digest === verbose;
    if (oversized && coveredSources.at(-1).digest === "א😀") oversizedPrefix = true;
    return { ...reading, inputTokens: oversized ? sliceInputCapacity + 1 : sliceInputCapacity };
  });
  let repairs = 0;
  f.invoke.mockImplementation(async input => {
    const wire = envelope(input);
    if (wire.kind === "runtime_semantic_compaction_digest_repair_v1") {
      expect(oversizedPrefix).toBe(true);
      expect(wire).toMatchObject({ heldDigest: verbose, newSources: [
        { sourceKey: "source_2", sourceRef: old.sourceRef, content: old.content },
      ] });
      repairs++;
      return { text: JSON.stringify({ source_2: old.content }), meta: {} };
    }
    expect(input.format).toMatchObject({ schema: { properties: { sourceDigests: { required: ["source_5"] } } } });
    expect(wire).not.toHaveProperty("previousSourceDigests");
    if (!wire.sourceSlice) return cut;
    expect(wire.kind).toBe(updateKind);
    expect(wire.sourceSlice.sourceKey).toBe("source_5");
    if (wire.sourceSlice.range.startByte === 0) {
      expect(wire.sourceSlice.content).toBe("א😀");
      return answer({ source_5: "א😀" }, "Covered prefix");
    }
    expect(repairs).toBe(1);
    expect(wire.sourceSlice.content).toBe("Bé");
    expect(wire.previousContinuation?.currentState).toBe("Covered prefix");
    expect(wire.partialSourceFold).toMatchObject({ coveredThroughByte: 6,
      sourceDigests: [{ sourceKey: "source_5", digest: "א😀" }] });
    return answer({ source_5: source.content }, "Covered entire source");
  });
  const candidate = await generateSemanticCompactionCandidateBatched({ ...f.params, previous: stored });
  expect(repairs).toBe(1);
  expect(candidate.sourceDigests).toEqual([
    ...previous.sourceDigests.map((row, index) => index === 2 ? { ...row, digest: old.content } : row),
    { sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: source.content },
  ]);
  expect(f.store.get(candidate.scopeId)).toBe(stored);
  expect(stored).toEqual(previous);
});

test("inherited digests start a fresh continuation which rolls forward on subsequent slices", async () => {
  const fixture = prepared();
  fixture.invoke.mockImplementation(async input => {
    const message = envelope(input);
    if (!message.partialSourceFold) expect(message).not.toHaveProperty("previousContinuation");
    if (!message.sourceSlice) return cut;
    expect(message.kind).toBe(updateKind);
    if (message.sourceSlice.range.startByte === 0) {
      return answer({ source_5: "New objective evidence" }, "New objective started");
    }
    expect(message.previousContinuation?.currentState).toBe("New objective started");
    return answer({ source_5: "Complete new objective evidence" });
  });
  const { previous, ...params } = fixture.params;
  const candidate = await generateSemanticCompactionCandidateBatched({ ...params, inheritedSourceDigests: previous.sourceDigests });
  expect(fixture.invoke).toHaveBeenCalledTimes(3);
  expect(candidate.sourceDigests).toEqual([...previous.sourceDigests, {
    sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint, digest: "Complete new objective evidence",
  }]);
});

test("SUPER still requests all slots and stops after a second cut", async () => {
  const fixture = prepared("supervisor-worker-v1");
  fixture.invoke.mockResolvedValue(cut);
  await expect(generateSemanticCompactionCandidateBatched(fixture.params)).rejects.toThrow("output_incomplete");
  expect(fixture.invoke.mock.calls.map(([input]) => envelope(input).kind)).toEqual([
    "runtime_semantic_compaction_input_v2", "runtime_semantic_compaction_slice_input_v1",
  ]);
  const required = [...earlierSources, source].map((_, index) => `source_${index}`);
  for (const [input] of fixture.invoke.mock.calls) {
    expect(input.format).toMatchObject({ schema: { properties: { sourceDigests: { required } } } });
  }
});

test("cancelling during the halved range propagates cancellation without another call", async () => {
  const fixture = prepared();
  const abort = new AbortController();
  fixture.invoke.mockImplementation(async input => {
    if (envelope(input).sourceSlice) abort.abort(new Error("cancelled during slice"));
    return cut;
  });
  await expect(generateSemanticCompactionCandidateBatched({
    ...fixture.params, request: { ...fixture.params.request, abortSignal: abort.signal },
  })).rejects.toThrow("cancelled during slice");
  expect(fixture.invoke).toHaveBeenCalledTimes(2);
  expect(envelope(fixture.invoke.mock.calls[1]![0]).kind).toBe(updateKind);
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
    return { ...reading, inputTokens: sliceInputCapacity + 1 };
  });
  await expect(generateSemanticCompactionCandidateBatched(fixture.params)).rejects.toThrow("invalid_context_compaction_output");
  expect(measured).toBe(true);
  expect(fixture.store.get(fixture.params.scopeId)).toEqual(fixture.previous);
});

test.each([{ sourceRef: "unregistered" }, { sourceFingerprint: hash("changed") }])(
  "EA verifies prior sources before calling the model (%o)", async mismatch => {
    const fixture = prepared();
    const previous = { ...fixture.previous, sourceDigests: fixture.previous.sourceDigests.map((digest, index) =>
      index === 0 ? { ...digest, ...mismatch } : digest) };
    await expect(generateSemanticCompactionCandidateBatched({ ...fixture.params, previous }))
      .rejects.toThrow("context_compaction_source_binding_required");
    expect(fixture.invoke).not.toHaveBeenCalled();
    expect(fixture.store.get(fixture.params.scopeId)).toEqual(fixture.previous);
  },
);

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
  expect(fixture.invoke.mock.calls.map(([input]) => envelope(input).kind)).toEqual([updateKind]);
});
