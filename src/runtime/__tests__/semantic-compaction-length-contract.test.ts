import { expect, test } from "vitest";
import {
  parseSemanticCompactionOutput,
  generateSemanticCompactionCandidateBatched,
} from "../context/semantic-compaction/index.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { createSemanticCompactionFormat } from "../context/semantic-compaction/format.js";
import { STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS } from "../model/repair-prompts.js";
import {
  compactContinuation,
  semanticContractFixture,
  COMPACTION_FACT,
} from "./support/semantic-compaction-contract-fixture.js";
import { semanticCompactionDigestSlots } from "./support/semantic-compaction-model-fixture.js";

// One token beyond this fixture's window after reserving output and safety.
const oversizedCheckpointTokens = 16_000 - 2_048 - 500 + 1;

test("preserves an aggregate continuation above the former character quota", () => {
  const { source } = semanticContractFixture();
  const continuation = compactContinuation({
    currentState: "😀".repeat(1000),
    nextStep: "N".repeat(2000),
    findings: ["F".repeat(2000), "G".repeat(2000), "exact final finding"],
  });
  expect(
    parseSemanticCompactionOutput(
      JSON.stringify({
        continuation,
        sourceDigests: semanticCompactionDigestSlots([COMPACTION_FACT]),
      }),
      [source],
    ),
  ).toEqual({
    ok: true,
    continuation,
    sourceDigests: [
      {
        sourceRef: source.sourceRef,
        sourceFingerprint: source.sourceFingerprint,
        digest: COMPACTION_FACT,
      },
    ],
  });
});

test.each([
  { currentState: "x".repeat(2001) },
  { findings: ["x".repeat(2001)] },
])("retains the length bound of each continuation text: %j", (overrides) => {
  const { source } = semanticContractFixture();
  expect(
    parseSemanticCompactionOutput(
      JSON.stringify({
        continuation: compactContinuation(overrides),
        sourceDigests: semanticCompactionDigestSlots([COMPACTION_FACT]),
      }),
      [source],
    ),
  ).toEqual({
    ok: false,
    issueCode: "context_compaction_continuation_invalid",
  });
});

test("repairs an oversized measured checkpoint without altering source bytes or committing early", async () => {
  const large = "Preserved detail ".repeat(600).trim();
  const fixture = semanticContractFixture({
    output: (attempt) =>
      JSON.stringify({
        continuation: compactContinuation(),
        sourceDigests: semanticCompactionDigestSlots([
          attempt === 1 ? large : COMPACTION_FACT,
        ]),
      }),
  });
  const originalCounter = fixture.countInputTokens.getMockImplementation()!;
  fixture.countInputTokens.mockImplementation(async (input) => {
    const measured = (await originalCounter(input))!;
    const containsLargeDigest = JSON.stringify(input.messages).includes(large);
    return { ...measured, inputTokens: containsLargeDigest ? oversizedCheckpointTokens : 1_000 };
  });
  const candidate = await generateSemanticCompactionCandidateBatched(
    fixture.params,
  );
  expect(fixture.invoke).toHaveBeenCalledTimes(2);
  expect(candidate.sourceDigests[0]?.digest).toBe(COMPACTION_FACT);
  expect(
    fixture.store.materializeSource(
      fixture.source.sourceRef,
      fixture.source.sourceFingerprint,
    ),
  ).toEqual(fixture.source);
  expect(fixture.store.get(candidate.scopeId)).toBeUndefined();
  fixture.store.commit(candidate);
  expect(fixture.store.get(candidate.scopeId)).toEqual(candidate);
});

const LONG_FINDING = "evidence ".repeat(280) + "exact final finding";

test.each([false, true])("EA preserves one long finding through token admission and restore (sliced=%s)", async (sliced) => {
  const fixture = semanticContractFixture({
    policy: "execution-agent-v1", sliced,
    output: () => JSON.stringify({
      continuation: compactContinuation({ findings: [LONG_FINDING] }),
      sourceDigests: semanticCompactionDigestSlots([COMPACTION_FACT]),
    }),
  });
  const candidate = await generateSemanticCompactionCandidateBatched(fixture.params);
  if (!sliced) expect(fixture.invoke).toHaveBeenCalledTimes(1);
  expect(candidate.continuation.findings).toEqual([LONG_FINDING]);
  for (const [input] of fixture.invoke.mock.calls) {
    expect(input.format).toMatchObject({ schema: { properties: { continuation: {
      required: expect.arrayContaining(["findings"]), properties: {
        findings: { items: { minLength: 1, description: expect.any(String) } },
        completed: { items: { maxLength: 2_000 } },
      },
    } } } });
    expect(input.format).not.toHaveProperty("schema.properties.continuation.properties.findings.items.maxLength");
    const constraints = JSON.stringify(input.format);
    expect(constraints).not.toContain("/findings/items/maxLength");
  }
  fixture.store.commit(candidate);
  const snapshot = JSON.parse(JSON.stringify(captureRequestContextCompaction(fixture.store)));
  const restored = restoreRequestContextCompaction(snapshot);
  expect(restored.get(candidate.scopeId)).toEqual(candidate);
  expect(restored.materializeSource(fixture.source.sourceRef, fixture.source.sourceFingerprint)).toEqual(fixture.source);
});

test("EA still rejects a long finding when the complete checkpoint exceeds its token allowance", async () => {
  const fixture = semanticContractFixture({
    policy: "execution-agent-v1",
    output: () => JSON.stringify({
      continuation: compactContinuation({ findings: [LONG_FINDING] }),
      sourceDigests: semanticCompactionDigestSlots([COMPACTION_FACT]),
    }),
  });
  const counter = fixture.countInputTokens.getMockImplementation()!;
  fixture.countInputTokens.mockImplementation(async input => {
    const measured = (await counter(input))!;
    const checkpoint = JSON.stringify(input.messages).includes(LONG_FINDING);
    return { ...measured, inputTokens: checkpoint ? oversizedCheckpointTokens : measured.inputTokens };
  });
  await expect(generateSemanticCompactionCandidateBatched(fixture.params)).rejects.toMatchObject({
    issues: [expect.objectContaining({ code: "context_compaction_checkpoint_tokens_exceeded" })],
  });
  expect(fixture.store.get(fixture.params.scopeId)).toBeUndefined();
});

test("mixed-consumer checkpoints keep the hard finding limit", () => {
  const { source } = semanticContractFixture();
  const consumers = ["execution.decision", "worker.decision"] as const;
  const output = JSON.stringify({
    continuation: compactContinuation({ findings: [LONG_FINDING] }),
    sourceDigests: semanticCompactionDigestSlots([COMPACTION_FACT]),
  });
  expect(parseSemanticCompactionOutput(output, [source], 0, consumers)).toMatchObject({
    ok: false, issueCode: "context_compaction_continuation_invalid",
  });
  expect(createSemanticCompactionFormat([source], 4_800, undefined, 0, consumers).schema)
    .toMatchObject({ properties: { continuation: { properties: { findings: { items: { maxLength: 2_000 } } } } } });
});

const LONG_LIST = Array.from({ length: 25 }, (_, index) => `finding ${index + 1}`);

test("a list longer than the offered count is accepted at once and survives the store", async () => {
  const fixture = semanticContractFixture({
    output: () =>
      JSON.stringify({
        continuation: compactContinuation({ findings: LONG_LIST }),
        sourceDigests: semanticCompactionDigestSlots([COMPACTION_FACT]),
      }),
  });
  const candidate = await generateSemanticCompactionCandidateBatched(
    fixture.params,
  );
  expect(fixture.invoke).toHaveBeenCalledTimes(1);
  expect(candidate.continuation.findings).toEqual(LONG_LIST);
  fixture.store.commit(candidate);
  expect(fixture.store.get(candidate.scopeId)).toEqual(candidate);
});

test("a long list is still refused when the checkpoint exceeds its token budget", async () => {
  const fixture = semanticContractFixture({
    output: () =>
      JSON.stringify({
        continuation: compactContinuation({ findings: LONG_LIST }),
        sourceDigests: semanticCompactionDigestSlots([COMPACTION_FACT]),
      }),
  });
  const originalCounter = fixture.countInputTokens.getMockImplementation()!;
  fixture.countInputTokens.mockImplementation(async (input) => {
    const measured = (await originalCounter(input))!;
    const carriesLongList = JSON.stringify(input.messages).includes(LONG_LIST[24]!);
    return { ...measured, inputTokens: carriesLongList ? oversizedCheckpointTokens : 1_000 };
  });
  await expect(
    generateSemanticCompactionCandidateBatched(fixture.params),
  ).rejects.toMatchObject({
    issues: [
      expect.objectContaining({
        code: "context_compaction_checkpoint_tokens_exceeded",
      }),
    ],
  });
  expect(fixture.store.get(fixture.params.scopeId)).toBeUndefined();
});

test("exhaustion leaves an earlier checkpoint unchanged", async () => {
  const fixture = semanticContractFixture({ output: () => "not-json" });
  const earlier = {
    ...fixture.params.binding,
    kind: "runtime_semantic_compaction_checkpoint_v2" as const,
    scopeId: fixture.params.scopeId,
    sourceRevision: 0,
    sourceDigests: [
      {
        sourceRef: "old-source",
        sourceFingerprint: fixture.source.sourceFingerprint,
        digest: COMPACTION_FACT,
      },
    ],
    continuation: compactContinuation(),
  };
  fixture.store.registerSources([
    { ...fixture.source, sourceRef: "old-source" },
  ]);
  fixture.store.commit(earlier);
  await expect(
    generateSemanticCompactionCandidateBatched({
      ...fixture.params,
      previous: earlier,
    }),
  ).rejects.toThrow();
  expect(fixture.invoke).toHaveBeenCalledTimes(
    STRUCTURED_MODEL_MAX_REPAIR_ATTEMPTS + 1,
  );
  expect(fixture.store.get(earlier.scopeId)).toEqual(earlier);
});
