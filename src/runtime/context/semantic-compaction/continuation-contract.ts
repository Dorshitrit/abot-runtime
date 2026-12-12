import type { ModelStep } from "../../../shared/model-steps.js";

/** Structural storage contract. Actual projected token budgets are enforced at admission. */
export const SEMANTIC_COMPACTION_TEXT_MAX_LENGTH = 2_000;
/**
 * The list size offered to the model. A provider that cannot enforce an
 * array bound may return a longer list, and a model-authored list is accepted
 * at any length: the checkpoint token budget bounds the whole checkpoint.
 */
export const SEMANTIC_COMPACTION_LIST_MAX_COUNT = 24;

export type SemanticCompactionContinuation = Readonly<{
  /** Runtime-authored representation; omitted for legacy/structured continuations. */
  format?: "raw_handoff_v1";
  completed: readonly string[];
  currentState: string;
  findings: readonly string[];
  evidenceRefs: readonly string[];
  artifacts: readonly string[];
  decisions: readonly string[];
  failedApproaches: readonly string[];
  openWork: readonly string[];
  blockers: readonly string[];
  nextStep: string;
}>;

export function hasExclusiveExecutionCompactionConsumers(
  consumers: readonly ModelStep[],
): boolean {
  if (consumers.length === 0) return false;
  return consumers.every(isExecutionCompactionConsumer);
}

function isExecutionCompactionConsumer(consumer: ModelStep): boolean {
  return consumer === "execution.decision" || consumer === "execution.response";
}

export function isValidSemanticCompactionContinuation(
  continuation: SemanticCompactionContinuation,
  allowedConsumers: readonly ModelStep[] = [],
): boolean {
  if (!hasContinuationRecord(continuation)) return false;
  if (!hasSupportedContinuationFormat(continuation)) return false;
  if (!hasValidContinuationState(continuation)) return false;
  if (!isBoundedContinuationText(continuation.nextStep)) return false;
  return hasValidContinuationLists(continuation, allowedConsumers);
}

function hasContinuationRecord(value: SemanticCompactionContinuation): boolean {
  return value !== null && typeof value === "object";
}

function hasSupportedContinuationFormat(
  value: SemanticCompactionContinuation,
): boolean {
  return value.format === undefined || value.format === "raw_handoff_v1";
}

function hasValidContinuationState(
  value: SemanticCompactionContinuation,
): boolean {
  // RAW contains the entire handoff, rather than one structured field. Keep it
  // verbatim; the complete checkpoint and consuming envelope must fit their budgets.
  if (value.format === "raw_handoff_v1")
    return isCanonicalContinuationText(value.currentState);
  return isBoundedContinuationText(value.currentState);
}

function hasValidContinuationLists(
  value: SemanticCompactionContinuation,
  allowedConsumers: readonly ModelStep[],
): boolean {
  const lists = [
    value.completed,
    value.evidenceRefs,
    value.artifacts,
    value.decisions,
    value.failedApproaches,
    value.openWork,
    value.blockers,
  ];
  // RAW lists are runtime-authored and keep their count bound.
  if (value.format === "raw_handoff_v1")
    return isCountBoundedContinuationList(value.findings) && lists.every(isCountBoundedContinuationList);
  const validFinding = hasExclusiveExecutionCompactionConsumers(allowedConsumers)
    ? isCanonicalContinuationText : isBoundedContinuationText;
  return Array.isArray(value.findings) && value.findings.every(validFinding) && lists.every(isContinuationTextList);
}

function isContinuationTextList(value: readonly string[]): boolean {
  if (!Array.isArray(value)) return false;
  return value.every(isBoundedContinuationText);
}

function isCountBoundedContinuationList(value: readonly string[]): boolean {
  if (!isContinuationTextList(value)) return false;
  return value.length <= SEMANTIC_COMPACTION_LIST_MAX_COUNT;
}

function isBoundedContinuationText(value: string): boolean {
  if (!isCanonicalContinuationText(value)) return false;
  return value.length <= SEMANTIC_COMPACTION_TEXT_MAX_LENGTH;
}

function isCanonicalContinuationText(value: string): boolean {
  if (typeof value !== "string") return false;
  if (value.trim().length === 0) return false;
  return value === value.trim();
}
