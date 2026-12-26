import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { withModelAbortSignal } from "../model/scoped-model-abort.js";
import { assessRequestMessagesBudget } from "../context/request-context-budget.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { createCheckpointCapacityCheck } from "../context/semantic-compaction/consumer-checkpoint-budget.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionCheckpoint } from "../context/semantic-compaction/contracts.js";
import { generateSemanticCompactionCandidateBatched } from "../context/semantic-compaction/run.js";
import { compactContinuation, readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionReplacementSlots } from "./support/semantic-compaction-replacement-fixture.js";

const hardLimit = 26_704;
const continuation = compactContinuation({ evidenceRefs: ["source-0"], blockers: ["Missing confirmation for target."] });
const concise = "Source-0 status failed; expected ready; target report.txt.";
const haikuDigestLengths = [42, 59, 38, 1055, 38, 585, 46, 988, 34, 876, 58, 78, 57, 66, 56, 41, 49, 48, 60, 53, 69, 485, 37, 218, 56, 111, 92, 103, 132, 306, 108];

function incidentFixture(previousCount: number, rejectedTokens: number, lengths?: readonly number[], options: {
  newCount?: number; consumer?: "execution.decision" | "execution.response" | "capability.controls"; writingTarget?: number | null;
  sourceContent?: Readonly<Record<number, string>>;
} = {}) {
  const consumer = options.consumer ?? "execution.decision";
  const sources = Array.from({ length: previousCount + (options.newCount ?? 4) }, (_, i) => {
    const content = options.sourceContent?.[i] ?? (!lengths && i === 0 ? concise : `target=entry-${i}; state=ready`);
    return { sourceRef: `source-${i}`, sourceFingerprint: hash(content), content };
  });
  const held = sources.map(({ sourceRef, sourceFingerprint, content }, i) => ({
    sourceRef, sourceFingerprint, digest: lengths ? content.padEnd(lengths[i]! - 1, " repeated observed state") + "." :
      i ? content : concise + " Repeated observed status.".repeat(96),
  }));
  const author = vi.fn((messages: readonly ChatMessage[]) => {
    const env = readCompactionEnvelope(messages);
    if (env.kind === "runtime_semantic_compaction_digest_repair_v1") {
      const source = env.newSources![0]!;
      expect(source.content).toBe(sources.find(entry => entry.sourceRef === source.sourceRef)!.content);
      return JSON.stringify({ [source.sourceKey]: source.content });
    }
    return JSON.stringify({ continuation, sourceDigests: semanticCompactionReplacementSlots(env, ref =>
      held.find(source => source.sourceRef === ref)!.digest) });
  });
  const f = semanticContractFixture({ policy: "execution-agent-v1", contextWindowTokens: 32_000,
    output: (_attempt, messages) => author(messages) });
  const binding = { ...f.params.binding, allowedConsumers: [consumer] };
  const previous: SemanticCompactionCheckpoint = { kind: "runtime_semantic_compaction_checkpoint_v2", ...binding,
    scopeId: f.params.scopeId, sourceRevision: 1, sourceDigests: held.slice(0, previousCount), continuation };
  f.store.registerSources(sources.slice(0, previousCount));
  f.store.commit(previous);
  const abort = new AbortController();
  const measuredCandidates: SemanticCompactionCheckpoint[] = [];
  const proseTokens = (digests: typeof held) => Math.ceil(digests.reduce((sum, source) => sum + source.digest.length, 0) / (lengths ? 3 : 1));
  const fixedCost = rejectedTokens - proseTokens(held);
  const measure = vi.fn(async (messages: readonly ChatMessage[], signal: AbortSignal) => {
    signal.throwIfAborted();
    expect(messages[0]!.content).toContain("immutable tools, schema and receipts");
    const checkpoint = JSON.parse(messages[1]!.content) as { coveredSources: typeof held };
    expect(checkpoint.coveredSources.map(s => [s.sourceRef, s.sourceFingerprint])).toEqual(held.map(s => [s.sourceRef, s.sourceFingerprint]));
    return assessRequestMessagesBudget({ messages, measuredInputTokens: fixedCost + proseTokens(checkpoint.coveredSources),
      budget: { contextWindowTokens: 32_000, safetyReserveTokens: 1_200, outputReserveTokens: 4_096, attachmentReserveTokens: 0 } });
  });
  const capacity = createCheckpointCapacityCheck(consumer, measure, candidate => {
    measuredCandidates.push(candidate);
    return [{ role: "system", content: "immutable tools, schema and receipts" }, buildCheckpointMessage(candidate)];
  })!;
  const run = () => generateSemanticCompactionCandidateBatched({ ...f.params, request: withModelAbortSignal(f.params.request, abort.signal),
    previous, binding, consumer, sourceRevision: 2, sources: sources.slice(previousCount),
    measureCheckpointTarget: async () => options.writingTarget === null ? undefined : options.writingTarget ?? 775,
    checkCheckpointCapacity: capacity.check });
  return { ...f, previous, sources, held, author, measure, measuredCandidates, abort, run };
}

test("the first valid terminal Haiku candidate after two invalid continuations can recover a 45-token full-input overage", async () => {
  const f = incidentFixture(11, 26_749, undefined, { newCount: 2, writingTarget: 5657 });
  const author = f.author.getMockImplementation()!;
  f.author.mockImplementation(messages => {
    const output = author(messages);
    if (f.author.mock.calls.length > 2) return output;
    const parsed = JSON.parse(output);
    return JSON.stringify({ ...parsed, continuation: { ...parsed.continuation, currentState: "" } });
  });
  const counter = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => {
    const original = (await counter(input))!;
    const wire = readCompactionEnvelope(input.messages as ChatMessage[]);
    return wire.kind === "runtime_semantic_compaction_checkpoint_v2" ? { ...original, inputTokens: 7757 } : original;
  });
  const candidate = await f.run();
  expect(f.author.mock.calls.map(([messages]) => readCompactionEnvelope(messages).kind)).toEqual([
    "runtime_semantic_compaction_input_v2", "runtime_semantic_compaction_input_v2",
    "runtime_semantic_compaction_input_v2", "runtime_semantic_compaction_digest_repair_v1",
  ]);
  const read = await Promise.all(f.measure.mock.results.map(result => result.value!));
  expect(read.map(value => value.budget.measuredInputTokens)[0]).toBe(26_749);
  expect(read).toHaveLength(3); // current valid output, physical floor, actual tightened input
  expect(read.at(-1)!.fits).toBe(true);
  expect(candidate.sourceDigests).toEqual([{ ...f.held[0], digest: concise }, ...f.held.slice(1)]);
  expect(candidate.continuation).toEqual(continuation);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test.each([
  { consumer: "execution.response", writingTarget: 6000 },
  { consumer: "capability.controls", writingTarget: null },
] as const)("$consumer measures the full input even below its writing target or with an embedded checkpoint", async options => {
  const f = incidentFixture(11, 26_749, undefined, { newCount: 2, ...options });
  const candidate = await f.run();
  expect(f.author).toHaveBeenCalledTimes(3);
  expect(f.measure).toHaveBeenCalledTimes(4);
  expect(candidate.sourceDigests).toEqual([{ ...f.held[0], digest: concise }, ...f.held.slice(1)]);
});

test("a smaller estimate cannot replace the provider's rejected full-input count", async () => {
  const f = incidentFixture(11, 26_749, undefined, { newCount: 2 });
  const measure = f.measure.getMockImplementation()!;
  f.measure.mockImplementation(async (messages, signal) => {
    const result = await measure(messages, signal);
    if (f.measuredCandidates.at(-1)!.sourceDigests[0]!.digest !== concise) return result;
    return { ...result, fits: true, budget: { ...result.budget, measuredInputTokens: undefined, estimatedInputTokens: 500 } };
  });
  await expect(f.run()).rejects.toMatchObject({ inputBudget: { measurement: "measured", inputTokens: 26_749 } });
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test.each([{ prior: 27, fullTokens: 28_092 }, { prior: 21, fullTokens: 28_068 }])(
  "recovers the complete Haiku decision with $prior previously held and four new sources", async ({ prior, fullTokens }) => {
    const f = incidentFixture(prior, fullTokens);
    const candidate = await f.run();
    expect(f.author).toHaveBeenCalledTimes(3);
    expect(candidate.continuation).toEqual(continuation);
    expect(candidate.sourceDigests).toEqual([{ ...f.held[0], digest: concise }, ...f.held.slice(1)]);
    expect(f.measure).toHaveBeenCalledTimes(4); // initial, global correction, fixed floor, targeted replacement
    expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
    f.store.commit(candidate);
    expect(f.store.snapshot!().sources).toEqual(f.sources);
  });

test("keeps the previous checkpoint if fixed consumer context already exceeds capacity", async () => {
  const f = incidentFixture(27, 36_000);
  await expect(f.run()).rejects.toMatchObject({ message: "context_compaction_envelope_exceeds_available_input",
    inputBudget: { inputTokens: 36_000, availableInputTokens: hardLimit } });
  expect(f.author).toHaveBeenCalledTimes(2);
  expect(f.measure).toHaveBeenCalledTimes(3);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test("a fitting global candidate never starts targeted digest authorship", async () => {
  const f = incidentFixture(27, hardLimit);
  const result = await f.run();
  expect(result.sourceDigests).toEqual(f.held);
  expect(f.author).toHaveBeenCalledOnce();
  expect(f.measure).toHaveBeenCalledOnce();
});

test("distributes a 1,388-token deficit over the 31 recorded Haiku digest lengths and preserves exact facts", async () => {
  const f = incidentFixture(27, 28_092, haikuDigestLengths);
  const candidate = await f.run();
  const repairMessages = f.author.mock.calls.slice(2).map(([messages]) => {
    const body = messages.find(m => m.role === "user")!;
    const repair = JSON.parse(body.content);
    expect(repair).toMatchObject({ currentRequest: f.params.request.prompt, preservationObjectiveRef: "currentRequest" });
    expect(repair).not.toHaveProperty("preservationObjective");
    return repair as { targetCharacters: number; heldDigest: string; newSources: { sourceKey: string }[] };
  });
  expect(repairMessages.length).toBeGreaterThan(1);
  expect(repairMessages[0]!.newSources[0]!.sourceKey).toBe("source_3");
  expect(repairMessages[0]!.targetCharacters).toBeGreaterThan(150);
  expect(repairMessages.every(m => m.targetCharacters >= 64 && m.targetCharacters < m.heldDigest.length)).toBe(true);
  expect(candidate.sourceDigests.every((s, i) => s.digest.includes(f.sources[i]!.content))).toBe(true);
  expect(candidate.continuation).toEqual(continuation);
});

test("after two punctuation-only replies, evidence excerpts fit the input and placeholders never replace a source", async () => {
  const f = incidentFixture(27, 28_092, haikuDigestLengths);
  const original = f.author.getMockImplementation()!;
  f.author.mockImplementation(messages => {
    const e = readCompactionEnvelope(messages);
    if (e.kind === "runtime_semantic_compaction_digest_repair_v1")
      return JSON.stringify({ [e.newSources![0]!.sourceKey]: f.author.mock.calls.length === 3 ? "." : "…" });
    return original(messages);
  });
  const candidate = await f.run();
  expect(f.author).toHaveBeenCalledTimes(4);
  expect(candidate.sourceDigests.some(row => row.digest.endsWith(" […]"))).toBe(true);
  expect(candidate.sourceDigests.every((row, i) => row.digest.includes(f.sources[i]!.content))).toBe(true);
  expect(candidate.continuation).toEqual(continuation);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test("two unchanged author replies still produce a measured cut across more than 32 bound sources", async () => {
  const lengths = Array(35).fill(160);
  const f = incidentFixture(31, 26_749, lengths);
  const author = f.author.getMockImplementation()!;
  f.author.mockImplementation(messages => {
    const wire = readCompactionEnvelope(messages);
    if (wire.kind !== "runtime_semantic_compaction_digest_repair_v1") return author(messages);
    const row = wire.newSources![0]!;
    return JSON.stringify({ [row.sourceKey]: f.held.find(r => r.sourceRef === row.sourceRef)!.digest });
  });
  const initialMeasure = f.measure.getMockImplementation()!;
  f.measure.mockImplementation(async (messages, signal) => {
    const original = await initialMeasure(messages, signal);
    const rows = f.measuredCandidates.at(-1)!.sourceDigests;
    const shorter = rows.filter((row, index) => row.digest.length < f.held[index]!.digest.length).length;
    return assessRequestMessagesBudget({ messages, measuredInputTokens: shorter >= 33 ? 26_694 : 26_749, budget: original.budget });
  });
  const candidate = await f.run();
  expect(f.author).toHaveBeenCalledTimes(4);
  expect(candidate.sourceDigests).toHaveLength(35);
  expect(candidate.sourceDigests.filter(row => row.digest.endsWith(" […]")).length).toBeGreaterThanOrEqual(33);
  for (const [i, row] of candidate.sourceDigests.entries()) {
    expect(row.digest).toContain(f.sources[i]!.content);
    expect(f.store.materializeSource(row.sourceRef, row.sourceFingerprint)).toEqual(f.sources[i]);
  }
  expect(candidate.continuation).toEqual(continuation);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test("a fitting punctuation-only floor cannot stand in for the smallest readable source excerpts", async () => {
  const f = incidentFixture(11, 26_749, undefined, { newCount: 2 });
  const author = f.author.getMockImplementation()!;
  f.author.mockImplementation(messages => {
    const wire = readCompactionEnvelope(messages);
    return wire.kind === "runtime_semantic_compaction_digest_repair_v1" ? JSON.stringify({ source_0: "." }) : author(messages);
  });
  const measure = f.measure.getMockImplementation()!;
  f.measure.mockImplementation(async (messages, signal) => {
    const original = await measure(messages, signal);
    const digest = f.measuredCandidates.at(-1)!.sourceDigests[0]!.digest;
    return assessRequestMessagesBudget({ messages, measuredInputTokens: digest === "." ? 26_700 : 26_749, budget: original.budget });
  });
  await expect(f.run()).rejects.toMatchObject({ inputBudget: { inputTokens: 26_749, availableInputTokens: hardLimit } });
  expect(f.measuredCandidates.some(candidate => candidate.sourceDigests[0]!.digest.endsWith(" […]"))).toBe(true);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test("capacity rescue restores a placeholder from its verified source and preserves literal punctuation evidence", async () => {
  const f = incidentFixture(11, 26_749, undefined, { newCount: 2, sourceContent: { 12: "." } });
  const author = f.author.getMockImplementation()!;
  f.author.mockImplementation(messages => {
    const answer = author(messages);
    if (readCompactionEnvelope(messages).kind === "runtime_semantic_compaction_digest_repair_v1") return answer;
    const parsed = JSON.parse(answer);
    expect(Object.keys(parsed.sourceDigests)).toEqual(["source_11", "source_12"]);
    return JSON.stringify({ ...parsed, sourceDigests: { ...parsed.sourceDigests, source_11: "." } });
  });
  const candidate = await f.run();
  expect(candidate.sourceDigests.slice(1, 11)).toEqual(f.previous.sourceDigests.slice(1));
  expect(candidate.sourceDigests[11]).toEqual(f.held[11]);
  expect(f.sources[12]!.content).toBe(".");
  expect(candidate.sourceDigests[12]).toEqual(f.held[12]);
  expect(candidate.sourceDigests[0]!.digest).toBe(concise);
  expect(candidate.continuation).toEqual(continuation);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test("a fitting new-only floor still needs a verified prior source when the real new digest cannot fit", async () => {
  // The one-character floor saves 53 tokens. The entire new fact saves only 45.
  const f = incidentFixture(2, hardLimit + 49, [500, 28, 160], { newCount: 1, sourceContent: { 0: concise } });
  const saved = f.store.get(f.previous.scopeId);
  const author = f.author.getMockImplementation()!;
  const repairs: string[] = [];
  let priorRequestedAt = 0;
  f.author.mockImplementation(messages => {
    const wire = readCompactionEnvelope(messages);
    if (wire.kind === "runtime_semantic_compaction_digest_repair_v1") {
      expect(wire.newSources).toHaveLength(1);
      const { sourceRef, sourceKey, content } = wire.newSources![0]!;
      const index = Number(sourceKey.slice("source_".length));
      expect({ sourceRef, content, sourceFingerprint: hash(content) }).toEqual(f.sources[index]);
      repairs.push(sourceKey);
      if (sourceKey === "source_0") priorRequestedAt = f.measuredCandidates.length;
    } else {
      expect(wire).not.toHaveProperty("previousSourceDigests");
      expect(wire.newSources?.map(source => source.sourceKey)).toEqual(["source_2"]);
    }
    return author(messages);
  });
  const candidate = await f.run();
  expect(repairs).toEqual(["source_2", "source_0"]);
  const measurements = await Promise.all(f.measure.mock.results.map(result => result.value!));
  const beforePrior = f.measuredCandidates.slice(0, priorRequestedAt);
  const floor = beforePrior.findIndex(({ sourceDigests }) =>
    sourceDigests[0]!.digest === f.held[0]!.digest && sourceDigests[2]!.digest === ".");
  const shortened = beforePrior.findIndex(({ sourceDigests }) => sourceDigests[2]!.digest === f.sources[2]!.content);
  expect(floor).toBeGreaterThanOrEqual(0);
  expect(measurements[floor]!.fits).toBe(true);
  expect(shortened).toBeGreaterThan(floor);
  expect(measurements[shortened]!.fits).toBe(false);
  expect(measurements.at(-1)!.fits).toBe(true);
  expect(candidate.sourceDigests[0]).toEqual({ ...f.held[0], digest: concise });
  expect(candidate.sourceDigests[1]).toEqual(f.held[1]);
  expect(candidate.sourceDigests[2]!.digest).toContain(f.sources[2]!.content);
  expect(candidate.continuation).toEqual(continuation);
  expect(f.store.get(f.previous.scopeId)).toBe(saved);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
});

test("unadmittable originals do not spend the no-progress allowance of smaller eligible sources", async () => {
  const f = incidentFixture(27, 27_010, haikuDigestLengths);
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => {
    const measured = await count(input);
    const env = readCompactionEnvelope(input.messages as ChatMessage[]);
    if (measured && env.kind === "runtime_semantic_compaction_digest_repair_v1" &&
        ["source-3", "source-7"].includes(env.newSources![0]!.sourceRef))
      return { ...measured, inputTokens: 40_000 };
    return measured;
  });
  const candidate = await f.run();
  expect(candidate.sourceDigests[3]).toEqual(f.held[3]);
  expect(candidate.sourceDigests[7]).toEqual(f.held[7]);
  expect(candidate.sourceDigests[9]!.digest).toBe(f.sources[9]!.content);
  expect(candidate.continuation).toEqual(continuation);
});

test("cancellation during a targeted remeasurement preserves the previous checkpoint", async () => {
  const f = incidentFixture(27, 28_092);
  const measure = f.measure.getMockImplementation()!;
  const stop = new Error("request_cancelled");
  f.measure.mockImplementation(async (messages, signal) => {
    if (f.measure.mock.calls.length === 4) f.abort.abort(stop);
    return measure(messages, signal);
  });
  await expect(f.run()).rejects.toBe(stop);
  expect(f.store.get(f.previous.scopeId)).toEqual(f.previous);
  expect(f.author).toHaveBeenCalledTimes(3);
});
