import type { ModelTokenEstimationConfig } from "../../../model-gateway/types.js";
import { estimateTextTokens } from "../../context/token-estimator.js";
import { OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH } from "../../orchestration/capability-adapters/observation-output.js";
import { ROLE_CALL_RESULT_MAX_LENGTH, type RoleCapabilityResultReference } from "../../orchestration/role-calls/index.js";
import {
  REVIEWER_ITEM_SUMMARY_MAX_LENGTH,
  REVIEWER_MAX_EVIDENCE,
  type ReviewerEvidence,
} from "./contracts.js";

export type ReviewerContentBudget = Readonly<{
  maxTokens: number;
  verifiedSourcesOnly?: true;
  tokenEstimation?: ModelTokenEstimationConfig;
}>;

export type ReviewerEvidenceCandidate = Readonly<{
  executionId: string;
  attempt?: ReviewerEvidence["attempt"];
  verifiedCompactedSource?: true;
  skillGuidance?: boolean;
  outcome: "succeeded" | "failed";
  summary: string;
  content?: string;
  references?: readonly RoleCapabilityResultReference[];
  subjectRef: string;
}>;

export type ReviewerFinalEvidenceProjection = Readonly<{
  evidence: readonly ReviewerEvidence[];
  projectionComplete: boolean;
  sourceExecutionCount: number;
  retainedFailedExecutionCount: number;
  retainedUntargetedExecutionCount: number;
  sourceContentCount: number;
  sourceContentChars: number;
  retainedContentCount: number;
  retainedContentChars: number;
  omittedContentCount: number;
  omittedContentChars: number;
}>;

const REVIEWER_SUMMARY_CONTINUATION_KIND =
  "runtime_reviewer_evidence_summary_continuation_v1" as const;

/** Keep independent receipts in ledger order. Parallel peers share an attempt. */
export function projectReviewerFinalEvidence(
  candidates: readonly ReviewerEvidenceCandidate[],
  contentBudget: ReviewerContentBudget,
): ReviewerFinalEvidenceProjection {
  const firstRetained = Math.max(0, candidates.length - REVIEWER_MAX_EVIDENCE);
  const evidence: ReviewerEvidence[] = [];
  let projectionComplete = firstRetained === 0;
  let retainedFailedExecutionCount = 0;
  let retainedUntargetedExecutionCount = 0;
  let sourceContentCount = 0;
  let sourceContentChars = 0;
  let retainedContentCount = 0;
  let retainedContentChars = 0;
  let omittedContentCount = 0;
  let omittedContentChars = 0;
  const sources: { index: number; content: string; verified: boolean }[] = [];

  for (const [index, candidate] of candidates.entries()) {
    const content = projectEvidenceSourceContent(candidate);
    if (!content) continue;
    sourceContentCount += 1;
    sourceContentChars += content.length;
    if (index < firstRetained) {
      omittedContentCount += 1;
      omittedContentChars += content.length;
      continue;
    }
    sources.push({ index, content, verified: candidate.verifiedCompactedSource === true });
  }

  const projectedContent = allocateContentFairly(sources, contentBudget);
  for (const { index, content } of sources) {
    const contentProjection = projectedContent.get(index);
    if (contentProjection) {
      retainedContentCount += 1;
      retainedContentChars += contentProjection.retainedSourceChars;
    }
    const omitted = contentProjection?.omittedSourceChars ?? content.length;
    if (omitted > 0) {
      omittedContentCount += 1;
      omittedContentChars += omitted;
      projectionComplete = false;
    }
  }

  for (let index = firstRetained; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    if (candidate.outcome === "failed") retainedFailedExecutionCount += 1;
    if (!candidate.references?.length) retainedUntargetedExecutionCount += 1;
    const content = projectedContent.get(index)?.value;
    evidence.push(
      Object.freeze({
        evidenceRef: candidate.executionId,
        ...(candidate.attempt ? { attempt: candidate.attempt } : {}),
        kind: candidate.skillGuidance
          ? "skill_guidance"
          : "capability_execution",
        outcome: candidate.outcome,
        subjectRefs: Object.freeze([candidate.subjectRef]),
        summary: boundedSummary(candidate.summary),
        ...(candidate.references
          ? { references: Object.freeze([...candidate.references]) }
          : {}),
        ...(content ? { content } : {}),
      }),
    );
  }

  return Object.freeze({
    evidence: Object.freeze(evidence),
    projectionComplete,
    sourceExecutionCount: candidates.length,
    retainedFailedExecutionCount,
    retainedUntargetedExecutionCount,
    sourceContentCount,
    sourceContentChars,
    retainedContentCount,
    retainedContentChars,
    omittedContentCount,
    omittedContentChars,
  });
}

function projectEvidenceSourceContent(
  candidate: Pick<ReviewerEvidenceCandidate, "executionId" | "summary" | "content">,
): string | undefined {
  const summaryProjection = projectBoundedSummary(candidate.summary);
  const normalizedSummary = summaryProjection.normalized;
  if (!summaryProjection.continuation) {
    return candidate.content;
  }
  return JSON.stringify({
    kind: REVIEWER_SUMMARY_CONTINUATION_KIND,
    evidenceRef: candidate.executionId,
    summary: {
      sourceCharacters: normalizedSummary.length,
      retainedCharacters: summaryProjection.retained.length,
      continuation: summaryProjection.continuation,
    },
    ...(candidate.content
      ? { originalContent: candidate.content }
      : {}),
  });
}

/** Compare the exact runtime rendering, including a possible summary continuation.
 * Tool-authored JSON cannot declare that another part of a receipt was visible. */
export function reviewerRetainedReceipt(
  item: ReviewerEvidence,
  receipt: Readonly<{ summary?: string; content: string }>,
): boolean {
  const summary = receipt.summary ?? receipt.content;
  return item.summary === boundedSummary(summary) &&
    item.content === projectEvidenceSourceContent({
      executionId: item.evidenceRef, summary, content: receipt.summary ? receipt.content : undefined,
    });
}

type ContentProjection = Readonly<{
  value: string;
  retainedSourceChars: number;
  omittedSourceChars: number;
}>;

function allocateContentFairly(
  sources: readonly Readonly<{ index: number; content: string; verified: boolean }>[],
  budget: ReviewerContentBudget,
): ReadonlyMap<number, ContentProjection> {
  const allocations = new Map<number, ContentProjection>();
  let remainingTokens = Math.max(0, Math.floor(budget.maxTokens));
  // A verified checkpoint digest is already the compact view. Truncating its JSON can
  // leave a source identifier without the actual evidence, or produce malformed JSON.
  for (const { index, content, verified } of sources) {
    if (!verified) continue;
    const cost = estimateContentTokens(content, budget.tokenEstimation);
    if (cost > remainingTokens) continue;
    allocations.set(index, { value: content, retainedSourceChars: content.length, omittedSourceChars: 0 });
    remainingTokens -= cost;
  }
  if (budget.verifiedSourcesOnly) return allocations;
  let pending = sources.filter(source => !source.verified);

  while (pending.length > 0 && remainingTokens > 0) {
    const equalShare = Math.floor(remainingTokens / pending.length);
    if (equalShare <= 0) break;
    const fullyFitting = pending.filter(
      ({ content }) => estimateContentTokens(content, budget.tokenEstimation) <= equalShare,
    );
    if (fullyFitting.length > 0) {
      const fittingIndexes = new Set(fullyFitting.map(({ index }) => index));
      for (const source of fullyFitting) {
        const cost = estimateContentTokens(
          source.content,
          budget.tokenEstimation,
        );
        allocations.set(source.index, {
          value: source.content,
          retainedSourceChars: source.content.length,
          omittedSourceChars: 0,
        });
        remainingTokens -= cost;
      }
      pending = pending.filter(({ index }) => !fittingIndexes.has(index));
      continue;
    }

    const remainder = remainingTokens % pending.length;
    for (let index = 0; index < pending.length; index += 1) {
      const source = pending[index]!;
      const tokenShare = equalShare + (index < remainder ? 1 : 0);
      const projection = projectContentWithinBudget(
        source.content,
        tokenShare,
        budget.tokenEstimation,
      );
      if (projection) allocations.set(source.index, projection);
    }
    break;
  }

  return allocations;
}

function projectContentWithinBudget(
  source: string,
  maxTokens: number,
  tokenEstimation?: ModelTokenEstimationConfig,
): ContentProjection | undefined {
  if (estimateContentTokens(source, tokenEstimation) <= maxTokens) {
    return {
      value: source,
      retainedSourceChars: source.length,
      omittedSourceChars: 0,
    };
  }

  let low = 0;
  let high = source.length - 1;
  let best: ContentProjection | undefined;
  while (low <= high) {
    const retainedSourceChars = Math.floor((low + high) / 2);
    const value = createTruncatedContent(source, retainedSourceChars);
    const fits = estimateContentTokens(value, tokenEstimation) <= maxTokens;
    if (fits) {
      best = {
        value,
        retainedSourceChars,
        omittedSourceChars: source.length - retainedSourceChars,
      };
      low = retainedSourceChars + 1;
    } else {
      high = retainedSourceChars - 1;
    }
  }
  return best;
}

function createTruncatedContent(
  source: string,
  retainedSourceChars: number,
): string {
  const omittedSourceChars = source.length - retainedSourceChars;
  const marker = `[runtime projection omitted ${omittedSourceChars} of ${source.length} source characters]`;
  if (retainedSourceChars === 0) return marker;
  const headLength = Math.ceil(retainedSourceChars / 2);
  const tailLength = retainedSourceChars - headLength;
  return `${source.slice(0, headLength)}\n${marker}\n${
    tailLength > 0 ? source.slice(-tailLength) : ""
  }`;
}

export function estimateContentTokens(
  content: string,
  tokenEstimation?: ModelTokenEstimationConfig,
): number {
  return estimateTextTokens(JSON.stringify({ content }), tokenEstimation);
}

function boundedSummary(value: string): string {
  return projectBoundedSummary(value).retained;
}

function projectBoundedSummary(value: string): Readonly<{
  normalized: string;
  retained: string;
  continuation: string;
}> {
  const normalized = value.trim();
  // A raw result can stand in for a missing summary. Keep only its preview
  // in the fixed prompt and budget the exact remainder with the evidence.
  let boundary = normalized.length > ROLE_CALL_RESULT_MAX_LENGTH
    ? OBSERVATION_OUTPUT_PREVIEW_MAX_LENGTH
    : Math.min(normalized.length, REVIEWER_ITEM_SUMMARY_MAX_LENGTH);
  if (
    boundary > 0 &&
    boundary < normalized.length &&
    isHighSurrogate(normalized.charCodeAt(boundary - 1)) &&
    isLowSurrogate(normalized.charCodeAt(boundary))
  ) {
    boundary -= 1;
  }
  return Object.freeze({
    normalized,
    retained: normalized.slice(0, boundary),
    continuation: normalized.slice(boundary),
  });
}

function isHighSurrogate(value: number): boolean {
  return value >= 0xd800 && value <= 0xdbff;
}

function isLowSurrogate(value: number): boolean {
  return value >= 0xdc00 && value <= 0xdfff;
}
