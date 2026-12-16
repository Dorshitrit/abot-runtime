import type { ModelTokenEstimationConfig } from "../../../model-gateway/types.js";
import { estimateTextTokens } from "../../context/token-estimator.js";
import type {
  RoleCapabilityObservedEffect,
  RoleCapabilityResultReference,
} from "../../orchestration/role-calls/index.js";
import {
  REVIEWER_EVIDENCE_CONTENT_MAX_LENGTH,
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
  verifiedCompactedSource?: true;
  skillGuidance?: boolean;
  outcome: "succeeded" | "failed";
  observedEffect: RoleCapabilityObservedEffect;
  summary: string;
  content?: string;
  references?: readonly RoleCapabilityResultReference[];
  subjectRef: string;
}>;

export type ReviewerFinalEvidenceProjection = Readonly<{
  evidence: readonly ReviewerEvidence[];
  projectionComplete: boolean;
  sourceExecutionCount: number;
  supersededExecutionCount: number;
  supersededExecutionRefs: ReadonlyMap<string, readonly string[]>;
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

/**
 * Reduces settled execution history to the current effect for each known
 * logical target. It retains the latest execution, latest state-changing
 * transition, latest successful mutation, all still-current successful
 * observations, and each pinned transition's successful precondition
 * observations. This keeps a bounded transition chain without guessing which
 * same-target observation is authoritative or reusing stale observations.
 * Untargeted executions are retained because no sound supersession identity is
 * available for them.
 */
export function projectReviewerFinalEvidence(
  candidates: readonly ReviewerEvidenceCandidate[],
  contentBudget: ReviewerContentBudget,
): ReviewerFinalEvidenceProjection {
  const latestIndexByTarget = new Map<string, number>();
  const latestStateChangingIndexByTarget = new Map<string, number>();
  const latestSuccessfulMutationIndexByTarget = new Map<string, number>();
  const successfulObservationIndexesByTarget = new Map<string, number[]>();
  const stateChangingWitnessIndexesByTarget = new Map<
    string,
    readonly number[]
  >();
  const successfulMutationWitnessIndexesByTarget = new Map<
    string,
    readonly number[]
  >();
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const targets = new Set(
      (candidate.references ?? []).map(({ target }) => target),
    );
    for (const target of targets) {
      latestIndexByTarget.set(target, index);
      if (
        candidate.observedEffect === "mutation" ||
        candidate.observedEffect === "indeterminate"
      ) {
        const witnessIndexes = successfulObservationIndexesByTarget.get(target);
        latestStateChangingIndexByTarget.set(target, index);
        if (witnessIndexes && witnessIndexes.length > 0) {
          stateChangingWitnessIndexesByTarget.set(target, [...witnessIndexes]);
        } else {
          stateChangingWitnessIndexesByTarget.delete(target);
        }
        if (
          candidate.outcome === "succeeded" &&
          candidate.observedEffect === "mutation"
        ) {
          latestSuccessfulMutationIndexByTarget.set(target, index);
          if (witnessIndexes && witnessIndexes.length > 0) {
            successfulMutationWitnessIndexesByTarget.set(target, [
              ...witnessIndexes,
            ]);
          } else {
            successfulMutationWitnessIndexesByTarget.delete(target);
          }
        }
        successfulObservationIndexesByTarget.delete(target);
      } else if (
        candidate.outcome === "succeeded" &&
        candidate.observedEffect === "observation"
      ) {
        const observationIndexes =
          successfulObservationIndexesByTarget.get(target);
        if (observationIndexes) {
          observationIndexes.push(index);
        } else {
          successfulObservationIndexesByTarget.set(target, [index]);
        }
      }
    }
  }

  const coreIndexSet = new Set([
    ...latestIndexByTarget.values(),
    ...latestStateChangingIndexByTarget.values(),
    ...latestSuccessfulMutationIndexByTarget.values(),
    ...[...successfulObservationIndexesByTarget.values()].flat(),
  ]);
  const preconditionWitnessIndexes = new Set(
    [
      ...stateChangingWitnessIndexesByTarget.values(),
      ...successfulMutationWitnessIndexesByTarget.values(),
    ].flat(),
  );

  const evidence: ReviewerEvidence[] = [];
  let projectionComplete = true;
  const supersededExecutionRefs = new Map<string, readonly string[]>();
  let retainedFailedExecutionCount = 0;
  let retainedUntargetedExecutionCount = 0;
  let sourceContentCount = 0;
  let sourceContentChars = 0;
  let retainedContentCount = 0;
  let retainedContentChars = 0;
  let omittedContentCount = 0;
  let omittedContentChars = 0;
  const currentIndexes: number[] = [];
  const retainedWitnessIndexes: number[] = [];
  const sourceContentByIndex = new Map<number, string>();

  for (let index = 0; index < candidates.length; index += 1) {
    const sourceContent = projectEvidenceSourceContent(
      candidates[index]!,
    );
    if (!sourceContent) continue;
    sourceContentByIndex.set(index, sourceContent);
    sourceContentCount += 1;
    sourceContentChars += sourceContent.length;
  }

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]!;
    const targets = (candidate.references ?? []).map(({ target }) => target);
    const isCore = targets.length === 0 || coreIndexSet.has(index);
    const isWitness = !isCore && preconditionWitnessIndexes.has(index);
    if (!isCore && !isWitness) {
      // A later verification does not itself replace a mutation. Prefer the
      // current successful mutation, then the current transition for each target.
      const currentRefs = targets.map(target => {
        const mutationIndex = latestSuccessfulMutationIndexByTarget.get(target);
        if (mutationIndex !== undefined && mutationIndex > index) return candidates[mutationIndex]!.executionId;
        const transitionIndex = latestStateChangingIndexByTarget.get(target);
        if (transitionIndex !== undefined && transitionIndex > index) return candidates[transitionIndex]!.executionId;
        // A superseded execution cannot be the latest execution on any of its targets.
        return candidates[latestIndexByTarget.get(target)!]!.executionId;
      });
      supersededExecutionRefs.set(candidate.executionId, [...new Set(currentRefs)]);
      continue;
    }
    if (candidate.outcome === "failed") retainedFailedExecutionCount += 1;
    if (targets.length === 0) retainedUntargetedExecutionCount += 1;
    if (isWitness) {
      retainedWitnessIndexes.push(index);
    } else {
      currentIndexes.push(index);
    }
  }

  const retainedIndexes = [...currentIndexes, ...retainedWitnessIndexes].sort(
    (left, right) => left - right,
  );
  const projectedCurrentIndexes = currentIndexes.slice(-REVIEWER_MAX_EVIDENCE);
  const remainingWitnessSlots = Math.max(
    0,
    REVIEWER_MAX_EVIDENCE - projectedCurrentIndexes.length,
  );
  const projectedWitnessIndexes =
    remainingWitnessSlots > 0
      ? retainedWitnessIndexes.slice(-remainingWitnessSlots)
      : [];
  const projectedIndexes = [
    ...projectedCurrentIndexes,
    ...projectedWitnessIndexes,
  ].sort((left, right) => left - right);
  const projectedIndexSet = new Set(projectedIndexes);
  if (projectedIndexes.length !== retainedIndexes.length) {
    projectionComplete = false;
  }
  const projectedContent = allocateContentFairly(
    projectedIndexes.flatMap((index) => {
      const content = sourceContentByIndex.get(index);
      return content ? [{ index, content, verified: candidates[index]!.verifiedCompactedSource === true }] : [];
    }),
    contentBudget,
  );
  for (const index of retainedIndexes) {
    const sourceContent = sourceContentByIndex.get(index);
    if (!projectedIndexSet.has(index) && sourceContent) {
      omittedContentCount += 1;
      omittedContentChars += sourceContent.length;
    }
  }

  for (const index of projectedIndexes) {
    const candidate = candidates[index]!;
    const sourceContent = sourceContentByIndex.get(index);
    const contentProjection = projectedContent.get(index);
    const content = contentProjection?.value;
    if (sourceContent) {
      if (contentProjection) {
        retainedContentCount += 1;
        retainedContentChars += contentProjection.retainedSourceChars;
        if (contentProjection.omittedSourceChars > 0) {
          omittedContentCount += 1;
          omittedContentChars += contentProjection.omittedSourceChars;
          projectionComplete = false;
        }
      } else {
        omittedContentCount += 1;
        omittedContentChars += sourceContent.length;
        projectionComplete = false;
      }
    }
    evidence.push(
      Object.freeze({
        evidenceRef: candidate.executionId,
        kind: candidate.skillGuidance
          ? "skill_guidance"
          : "capability_execution",
        outcome: candidate.outcome,
        effect: candidate.observedEffect,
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
    supersededExecutionCount: supersededExecutionRefs.size,
    supersededExecutionRefs,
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
  candidate: ReviewerEvidenceCandidate,
): string | undefined {
  const summaryProjection = projectBoundedSummary(candidate.summary);
  const normalizedSummary = summaryProjection.normalized;
  if (normalizedSummary.length <= REVIEWER_ITEM_SUMMARY_MAX_LENGTH) {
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
    if (!verified || content.length > REVIEWER_EVIDENCE_CONTENT_MAX_LENGTH) continue;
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
      ({ content }) =>
        estimateContentTokens(content, budget.tokenEstimation) <=
        equalShare,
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
  if (
    source.length <= REVIEWER_EVIDENCE_CONTENT_MAX_LENGTH &&
    estimateContentTokens(source, tokenEstimation) <= maxTokens
  ) {
    return {
      value: source,
      retainedSourceChars: source.length,
      omittedSourceChars: 0,
    };
  }

  let low = 0;
  let high = Math.min(
    source.length,
    REVIEWER_EVIDENCE_CONTENT_MAX_LENGTH,
  );
  let best: ContentProjection | undefined;
  while (low <= high) {
    const retainedSourceChars = Math.floor((low + high) / 2);
    const value = createTruncatedContent(source, retainedSourceChars);
    const fits =
      value.length <= REVIEWER_EVIDENCE_CONTENT_MAX_LENGTH &&
      estimateContentTokens(value, tokenEstimation) <= maxTokens;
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
  let boundary = Math.min(normalized.length, REVIEWER_ITEM_SUMMARY_MAX_LENGTH);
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
