import { expect, test } from "vitest";
import {
  createSemanticCompactionSha256Fingerprint as hash,
  generateSemanticCompactionCandidateBatched,
} from "../context/semantic-compaction/index.js";
import {
  readCompactionEnvelope,
  semanticContractFixture,
} from "./support/semantic-compaction-contract-fixture.js";

type Fixture = ReturnType<typeof semanticContractFixture>;
type Invocation = Parameters<Fixture["invoke"]>[0];
type Envelope = ReturnType<typeof readCompactionEnvelope>;

const CUT_OUTPUT = { text: "", meta: { providerCompletionReason: "max_tokens" } };

function source(sourceRef: string, content: string) {
  return { sourceRef, content, sourceFingerprint: hash(content) };
}

function envelopeOf(input: Invocation): Envelope {
  return readCompactionEnvelope(input.messages as Parameters<typeof readCompactionEnvelope>[0]);
}

/** Describes each compactor call by what it was asked to digest. */
function describeCall(envelope: Envelope): string {
  if (!envelope.sourceSlice) return `batch:${envelope.newSources!.map(({ sourceRef }) => sourceRef).join("+")}`;
  const { startByte, endByteExclusive } = (envelope.sourceSlice as unknown as { range: { startByte: number; endByteExclusive: number } }).range;
  return `slice:${envelope.sourceSlice.sourceRef}:${startByte}-${endByteExclusive}`;
}

/** Cuts the output of every call the predicate selects; all other calls answer as the fixture does. */
function cutOutputWhen(fixture: Fixture, isCut: (envelope: Envelope) => boolean): string[] {
  const calls: string[] = [];
  const answer = fixture.invoke.getMockImplementation()!;
  fixture.invoke.mockImplementation(async (input) => {
    const envelope = envelopeOf(input);
    calls.push(describeCall(envelope));
    return isCut(envelope) ? CUT_OUTPUT : answer(input);
  });
  return calls;
}

const first = source("first", "First evidence");
const second = source("second", "Second evidence");
const multibyte = source("multibyte", "Aא😀éב🌍Z");
const multibyteBytes = Buffer.byteLength(multibyte.content, "utf8");

test("a batch whose output was cut is digested again with half its sources", async () => {
  const fixture = semanticContractFixture({ policy: "execution-agent-v1" });
  const calls = cutOutputWhen(fixture, (envelope) => (envelope.newSources?.length ?? 0) > 1);
  const candidate = await generateSemanticCompactionCandidateBatched({ ...fixture.params, sources: [first, second] });
  expect(calls).toEqual(["batch:first+second", "batch:first", "batch:second"]);
  expect(candidate.sourceDigests.map(({ sourceRef }) => sourceRef)).toEqual(["first", "second"]);
});

test("a single source whose output was cut is folded in slices that start at half the source", async () => {
  const fixture = semanticContractFixture({ policy: "execution-agent-v1" });
  const calls = cutOutputWhen(fixture, (envelope) => !envelope.sourceSlice);
  const candidate = await generateSemanticCompactionCandidateBatched({ ...fixture.params, sources: [multibyte] });
  expect(calls[0]).toBe("batch:multibyte");
  const slices = calls.slice(1).map((call) => call.split(":")[2]!.split("-").map(Number));
  expect(slices.length).toBeGreaterThan(1);
  expect(slices[0]![0]).toBe(0);
  expect(slices[0]![1]).toBeLessThanOrEqual(multibyteBytes / 2);
  // The slices are contiguous and cover the whole source.
  slices.slice(1).forEach(([start], index) => expect(start).toBe(slices[index]![1]));
  expect(slices.at(-1)![1]).toBe(multibyteBytes);
  expect(candidate.sourceDigests.map(({ sourceRef }) => sourceRef)).toEqual(["multibyte"]);
});

test("output that stays cut ends the compaction after a bounded number of smaller calls", async () => {
  const fixture = semanticContractFixture({ policy: "execution-agent-v1" });
  const calls = cutOutputWhen(fixture, () => true);
  await expect(generateSemanticCompactionCandidateBatched({ ...fixture.params, sources: [first, multibyte] }))
    .rejects.toThrow("output_incomplete");
  expect(calls).toHaveLength(3);
  expect(calls.slice(0, 2)).toEqual(["batch:first+multibyte", "batch:first"]);
  expect(calls[2]).toMatch(/^slice:first:0-/);
});

test("a failure other than cut output is not retried", async () => {
  const fixture = semanticContractFixture({ policy: "execution-agent-v1" });
  fixture.invoke.mockRejectedValue(new Error("provider_unavailable"));
  await expect(generateSemanticCompactionCandidateBatched({ ...fixture.params, sources: [first, second] }))
    .rejects.toThrow("provider_unavailable");
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
});
