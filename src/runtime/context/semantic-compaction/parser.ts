import type { ModelStep } from "../../../shared/model-steps.js";
import { isValidSemanticCompactionContinuation } from "./continuation-contract.js";
import {
  type SemanticCompactionContinuation,
  type SemanticCompactionDigest,
  type SemanticCompactionSourceIdentity,
} from "./contracts.js";
import { bindSemanticCompactionSourceSlots } from "./source-slots.js";

export type SemanticCompactionParseResult =
  | Readonly<{
      ok: true;
      continuation: SemanticCompactionContinuation;
      sourceDigests: readonly SemanticCompactionDigest[];
    }>
  | Readonly<{
      ok: false;
      issueCode: SemanticCompactionParseIssueCode;
    }>;

export const SEMANTIC_COMPACTION_PARSE_ISSUE_CODES = Object.freeze([
  "context_compaction_output_not_json",
  "context_compaction_output_shape_invalid",
  "context_compaction_continuation_invalid",
  "context_compaction_sources_invalid",
  "context_compaction_source_invalid",
  "context_compaction_digest_empty",
  "context_compaction_checkpoint_tokens_exceeded",
  "context_compaction_digest_not_semantic",
] as const);

export type SemanticCompactionParseIssueCode =
  (typeof SEMANTIC_COMPACTION_PARSE_ISSUE_CODES)[number];

const CONTINUATION_KEYS = Object.freeze([
  "completed",
  "currentState",
  "findings",
  "evidenceRefs",
  "artifacts",
  "decisions",
  "failedApproaches",
  "openWork",
  "blockers",
  "nextStep",
]);
const SHA256_DIGEST_PATTERN = /^(?:sha256:)?[a-f\d]{64}$/iu;

export function parseSemanticCompactionOutput(
  text: string,
  expectedSources: readonly SemanticCompactionSourceIdentity[],
  sourceKeyOffset = 0,
  allowedConsumers: readonly ModelStep[] = [],
): SemanticCompactionParseResult {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text.trim()) as unknown;
  } catch {
    return failure("context_compaction_output_not_json");
  }
  if (
    !isExactRecord(decoded, ["continuation", "sourceDigests"]) ||
    !isExactRecord(decoded.continuation, CONTINUATION_KEYS)
  ) {
    return failure("context_compaction_output_shape_invalid");
  }
  const continuation = parseContinuation(decoded.continuation);
  if (!continuation || !isValidSemanticCompactionContinuation(continuation, allowedConsumers)) {
    return failure("context_compaction_continuation_invalid");
  }
  const digests = decoded.sourceDigests;
  const sourceSlots = bindSemanticCompactionSourceSlots(expectedSources, sourceKeyOffset);
  const expectedRefs = expectedSources.map(({ sourceRef }) => sourceRef);
  if (
    expectedRefs.length === 0 ||
    new Set(expectedRefs).size !== expectedRefs.length ||
    !isExactRecord(
      digests,
      sourceSlots.map(({ sourceKey }) => sourceKey),
    )
  ) {
    return failure("context_compaction_sources_invalid");
  }
  const sourceDigests: SemanticCompactionDigest[] = [];
  for (const expectedSource of sourceSlots) {
    const digest = digests[expectedSource.sourceKey];
    if (typeof digest !== "string") {
      return failure("context_compaction_source_invalid");
    }
    const normalizedDigest = digest.trim();
    if (normalizedDigest.length === 0) {
      return failure("context_compaction_digest_empty");
    }
    if (
      normalizedDigest === expectedSource.sourceFingerprint ||
      SHA256_DIGEST_PATTERN.test(normalizedDigest)
    ) {
      return failure("context_compaction_digest_not_semantic");
    }
    sourceDigests.push(
      Object.freeze({
        sourceRef: expectedSource.sourceRef,
        sourceFingerprint: expectedSource.sourceFingerprint,
        digest: normalizedDigest,
      }),
    );
  }
  return Object.freeze({
    ok: true as const,
    continuation,
    sourceDigests: Object.freeze(sourceDigests),
  });
}

function parseContinuation(
  value: Record<string, unknown>,
): SemanticCompactionContinuation | undefined {
  const currentState = parseText(value.currentState);
  const nextStep = parseText(value.nextStep);
  const completed = parseTextList(value.completed);
  const findings = parseTextList(value.findings);
  const evidenceRefs = parseTextList(value.evidenceRefs);
  const artifacts = parseTextList(value.artifacts);
  const decisions = parseTextList(value.decisions);
  const failedApproaches = parseTextList(value.failedApproaches);
  const openWork = parseTextList(value.openWork);
  const blockers = parseTextList(value.blockers);
  if (
    !currentState ||
    !nextStep ||
    !completed ||
    !findings ||
    !evidenceRefs ||
    !artifacts ||
    !decisions ||
    !failedApproaches ||
    !openWork ||
    !blockers
  ) {
    return undefined;
  }
  return Object.freeze({
    completed,
    currentState,
    findings,
    evidenceRefs,
    artifacts,
    decisions,
    failedApproaches,
    openWork,
    blockers,
    nextStep,
  });
}

function parseText(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim();
}

/** Any number of entries: the checkpoint token budget bounds the list, not a count the provider may not enforce. */
function parseTextList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const entries = value.map(parseText);
  return entries.some((entry) => entry === undefined)
    ? undefined
    : Object.freeze(entries as string[]);
}

function isExactRecord(
  value: unknown,
  keys: readonly string[],
): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

function failure(
  issueCode: SemanticCompactionParseIssueCode,
): SemanticCompactionParseResult {
  return Object.freeze({ ok: false as const, issueCode });
}
