import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelGatewayInvokeParams } from "../ports.js";
import {
  createSemanticCompactionSha256Fingerprint as hash,
  generateSemanticCompactionCandidateBatched,
  type SemanticCompactionCheckpoint,
} from "../context/semantic-compaction/index.js";
import { compactContinuation, readCompactionEnvelope, semanticContractFixture } from "./support/semantic-compaction-contract-fixture.js";

const prior = Array.from({ length: 21 }, (_, index) => source(index, `Original observation ${index}`));

function source(index: number, content: string) {
  return { sourceRef: `tool-result:entry-${index}`, sourceFingerprint: hash(content), content };
}

function fixture(options: { sliced?: boolean; maxSourcesPerBatch?: number } = {},
  allowedConsumers: SemanticCompactionCheckpoint["allowedConsumers"] = ["execution.decision", "execution.response"]) {
  const f = semanticContractFixture({ ...options, policy: "execution-agent-v1" });
  const binding = { ...f.params.binding, allowedConsumers };
  const previous: SemanticCompactionCheckpoint = {
    ...binding, scopeId: f.params.scopeId, sourceRevision: 0,
    kind: "runtime_semantic_compaction_checkpoint_v2",
    continuation: compactContinuation({ currentState: "Waiting for the next observation" }),
    sourceDigests: prior.map(({ sourceRef, sourceFingerprint }, index) =>
      ({ sourceRef, sourceFingerprint, digest: `Preserved finding ${index}` })),
  };
  f.store.registerSources(prior);
  f.store.commit(previous);
  return { ...f, previous, params: { ...f.params, consumer: "execution.decision" as const, binding, previous } };
}

function expectNewSources(input: ModelGatewayInvokeParams, keys: string[]) {
  const messages = input.messages as ChatMessage[];
  const schema = (input.format as { schema: { properties: { sourceDigests: {
    required: string[]; properties: Record<string, unknown>;
  } } } }).schema.properties.sourceDigests;
  expect(schema.required).toEqual(keys);
  expect(Object.keys(schema.properties)).toEqual(keys);
  const serialized = JSON.stringify(messages);
  expect(serialized).not.toContain("Original observation");
  expect(serialized).not.toContain("Preserved finding");
  return readCompactionEnvelope(messages);
}

function answer(sourceDigests: Record<string, string>, currentState: string) {
  return { text: JSON.stringify({ continuation: compactContinuation({ currentState }), sourceDigests }), meta: {} };
}

test("a checkpoint shared with a worker keeps the full replacement contract", async () => {
  const f = fixture({}, ["execution.decision", "worker.decision"]);
  const keys = [...prior, f.source].map((_, i) => `source_${i}`);
  f.invoke.mockImplementation(async input => {
    expect(input.format).toMatchObject({ schema: { properties: { sourceDigests: { required: keys } } } });
    const wire = readCompactionEnvelope(input.messages as ChatMessage[]);
    expect(wire.previousSourceDigests?.map(row => row.digest)).toEqual(f.previous.sourceDigests.map(row => row.digest));
    return answer(Object.fromEntries(keys.map(key => [key, `Rewritten ${key}`])), "New state");
  });
  const result = await generateSemanticCompactionCandidateBatched(f.params);
  expect(result.sourceDigests.map(row => row.digest)).toEqual(keys.map(key => `Rewritten ${key}`));
  expect(f.store.get(result.scopeId)).toEqual(f.previous);
});

test.each([1, 2])("an EA batch of size %i updates only new slots and carries its own continuation", async size => {
  const f = fixture({ maxSourcesPerBatch: size });
  const sources = [source(21, "North: 4"), source(22, "South: 8")];
  let next = 0;
  let state = f.previous.continuation.currentState;
  f.invoke.mockImplementation(async input => {
    const batch = sources.slice(next, next + size);
    const keys = batch.map((_, index) => `source_${prior.length + next + index}`);
    const wire = expectNewSources(input, keys);
    expect(wire.previousContinuation).toEqual(compactContinuation({ currentState: state }));
    expect(wire.newSources).toEqual(batch.map((row, index) => expect.objectContaining({ ...row, sourceKey: keys[index] })));
    expect(JSON.stringify(input.messages)).not.toContain("Prior batch finding");
    next += batch.length;
    state = `Recorded ${next} readings`;
    return answer(Object.fromEntries(batch.map(({ content }, i) => [keys[i], `Prior batch finding ${content}`])), state);
  });
  const result = await generateSemanticCompactionCandidateBatched({ ...f.params, sources });
  expect(f.invoke).toHaveBeenCalledTimes(2 / size);
  expect(result.continuation.currentState).toBe("Recorded 2 readings");
  expect(result.sourceDigests).toEqual([
    ...f.previous.sourceDigests,
    ...sources.map(({ sourceRef, sourceFingerprint, content }) =>
      ({ sourceRef, sourceFingerprint, digest: `Prior batch finding ${content}` })),
  ]);
  expect(f.store.get(result.scopeId)).toEqual(f.previous);
});

test("an EA source sliced for input capacity rolls only its own digest across contiguous ranges", async () => {
  const f = fixture({ sliced: true });
  const current = source(21, "טמפרטורה 🌡️\n".repeat(2_000));
  let seen = "";
  let state = f.previous.continuation.currentState;
  f.invoke.mockImplementation(async input => {
    const wire = expectNewSources(input, ["source_21"]);
    const slice = wire.sourceSlice!;
    expect(wire.previousContinuation).toEqual(compactContinuation({ currentState: state }));
    expect(slice).toMatchObject({
      sourceKey: "source_21", sourceRef: current.sourceRef,
      range: { startByte: Buffer.byteLength(seen), totalBytes: Buffer.byteLength(current.content) },
    });
    if (seen) {
      expect(wire.partialSourceFold).toMatchObject({
        coveredThroughByte: Buffer.byteLength(seen),
        sourceDigests: [{ sourceKey: "source_21", digest: state }],
      });
    } else expect(wire.partialSourceFold).toBeUndefined();
    seen += slice.content;
    expect(slice.range.endByteExclusive).toBe(Buffer.byteLength(seen));
    state = `Observed through byte ${Buffer.byteLength(seen)}`;
    return answer({ source_21: state }, state);
  });
  const result = await generateSemanticCompactionCandidateBatched({
    ...f.params, consumer: "execution.response", sources: [current],
  });
  expect(f.invoke.mock.calls.length).toBeGreaterThan(1);
  expect(seen).toBe(current.content);
  expect(result.continuation.currentState).toBe(state);
  expect(result.sourceDigests).toEqual([...f.previous.sourceDigests, {
    sourceRef: current.sourceRef, sourceFingerprint: current.sourceFingerprint, digest: state,
  }]);
  expect(f.store.get(result.scopeId)).toEqual(f.previous);
});

test.each(["missing", "fingerprint", "overwrite"])("an EA update rejects invalid digests without committing (%s)", async mode => {
  const f = fixture();
  const slots: Record<string, string> = {};
  if (mode === "fingerprint") slots.source_21 = f.source.sourceFingerprint;
  if (mode === "overwrite") Object.assign(slots, { source_21: "New reading", source_0: "Overwritten" });
  f.invoke.mockResolvedValue(answer(slots, "Unverified state"));
  await expect(generateSemanticCompactionCandidateBatched(f.params)).rejects.toThrow("invalid_context_compaction_output");
  expect(f.invoke).toHaveBeenCalled();
  expect(f.store.get(f.params.scopeId)).toEqual(f.previous);
});
