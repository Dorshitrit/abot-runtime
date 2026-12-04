import { expect, test } from "vitest";
import { isValidSemanticCompactionContinuation } from "../context/semantic-compaction/continuation-contract.js";
import { createSuperContinuation } from "../context/super-compaction/continuation.js";
import { parseSemanticCompactionOutput } from "../context/semantic-compaction/parser.js";
import { createSemanticCompactionFormat } from "../context/semantic-compaction/format.js";
import {
  projectAnthropicFormat,
  projectOllamaFormat,
  projectOpenAIResponsesFormat,
} from "../../model-gateway/structured-output/projection.js";
import {
  createSemanticCompactionSha256Fingerprint as hash,
  type SemanticCompactionContinuation,
} from "../context/semantic-compaction/contracts.js";
import { bindSemanticCompactionSourceSlots } from "../context/semantic-compaction/source-slots.js";

function structured(currentState: string) {
  const { format, ...value } = createSuperContinuation(currentState);
  void format;
  return value;
}

const sources = [{ sourceRef: "receipt", sourceFingerprint: hash("observed") }];
const sourceDigests = Object.fromEntries(
  bindSemanticCompactionSourceSlots(sources).map(({ sourceKey }) => [
    sourceKey,
    "Observed receipt.",
  ]),
);
function parse(continuation: unknown) {
  return parseSemanticCompactionOutput(
    JSON.stringify({ continuation, sourceDigests }),
    sources,
  );
}

test("structured model output retains its field limits and cannot opt into RAW storage", () => {
  expect(parse(structured("x".repeat(2_000))).ok).toBe(true);
  expect(parse(structured("x".repeat(2_001)))).toEqual({
    ok: false,
    issueCode: "context_compaction_continuation_invalid",
  });
  expect(parse(createSuperContinuation("short"))).toEqual({
    ok: false,
    issueCode: "context_compaction_output_shape_invalid",
  });
  const format = createSemanticCompactionFormat(sources, 4_800);
  expect(format.schema).toMatchObject({
    properties: {
      continuation: {
        additionalProperties: false,
        properties: { currentState: { maxLength: 2_000 } },
      },
    },
  });
});

test.each([
  { currentState: "" },
  { currentState: " untrimmed" },
  { currentState: 42 },
  { format: "unknown" },
  { format: null },
  { nextStep: "x".repeat(2_001) },
  { findings: ["x".repeat(2_001)] },
  { blockers: Array(25).fill("blocked") },
  { completed: null },
])("RAW storage still rejects malformed continuation %j", (change) => {
  const continuation = {
    ...createSuperContinuation("x".repeat(2_119)),
    ...change,
  };
  expect(
    isValidSemanticCompactionContinuation(
      continuation as SemanticCompactionContinuation,
    ),
  ).toBe(false);
});

test("the persisted format distinguishes full RAW handoffs from bounded structured fields", () => {
  expect(
    isValidSemanticCompactionContinuation(
      createSuperContinuation("x".repeat(2_119)),
    ),
  ).toBe(true);
  expect(
    isValidSemanticCompactionContinuation(structured("x".repeat(2_119))),
  ).toBe(false);
  expect(
    isValidSemanticCompactionContinuation(structured("x".repeat(2_000))),
  ).toBe(true);
});

test("a model-authored list may exceed the offered count, while a RAW list keeps its bound", () => {
  const findings = Array.from({ length: 25 }, () => "finding");
  const structuredList = { ...structured("state"), findings };
  expect(parse(structuredList).ok).toBe(true);
  expect(isValidSemanticCompactionContinuation(structuredList)).toBe(true);
  expect(
    isValidSemanticCompactionContinuation({
      ...createSuperContinuation("state"),
      findings,
    }),
  ).toBe(false);
});

test("the offered list count reaches every provider that can enforce it", () => {
  const format = createSemanticCompactionFormat(sources, 4_800);
  const anthropic = projectAnthropicFormat(format);
  if (anthropic.transport !== "tool") throw new Error("expected the tool carrier");
  // The Anthropic grammar rejects the bound, so its model never sees the count.
  expect(anthropic.enforcement.strict).toBe(true);
  expect(JSON.stringify(anthropic.schema)).not.toContain("maxItems");
  expect(JSON.stringify(projectOpenAIResponsesFormat(format).format)).toContain('"maxItems":24');
  expect(JSON.stringify(projectOllamaFormat(format).format)).toContain('"maxItems":24');
});
