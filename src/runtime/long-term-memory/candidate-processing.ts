import type {
  LongTermMemoryRepository,
  LongTermMemoryRequestContext,
  MemoryCandidate,
  MemoryCandidateProcessingResult,
} from "./contracts.js";
import {
  classifyMemoryFailure,
  traceLongTermMemoryOperation,
} from "./diagnostics.js";
import { prepareMemoryCandidates } from "./candidate-preparation.js";
import { canAutomaticallyManageMemory } from "./automatic-management.js";
import type { LongTermMemoryManagementService } from "./management/contracts.js";
import { LongTermMemoryManagementError } from "./management/errors.js";
import type { LearningMemoryService } from "./maturation/contracts.js";
import { assertConversationReviewCause } from "./maturation/conversation-evidence.js";
import { MAX_LEARNING_DECISIONS } from "./maturation/decisions.js";
import {
  conversationEvidence, conversationMemoryBatchId, hasActiveContent, isUnreinforcedZero, prepareConversationDecisions,
} from "./conversation-candidates.js";
import { CONVERSATION_WRITE_OWNER } from "./conversation-write.js";
import { mergeMemoryTags, normalizeMemoryText } from "./policies/normalization.js";

export async function processMemoryCandidates(params: {
  repository: LongTermMemoryRepository;
  learning: LearningMemoryService;
  management: Pick<LongTermMemoryManagementService, "create" | "update">;
  candidates: readonly MemoryCandidate[];
  context: LongTermMemoryRequestContext;
  onExplicitSaveFailure?(): void;
  now?: () => Date;
}): Promise<MemoryCandidateProcessingResult> {
  const startedAt = Date.now();
  let acceptedCount = 0;
  let duplicateCount = 0;
  let explicitSavesPending = params.candidates.some(isExplicitSave);
  let rejectedExplicitSave = false;
  let reported = false;
  function reportUnfinishedSave() {
    if (reported || !(explicitSavesPending || rejectedExplicitSave)) return;
    reported = true;
    try { params.onExplicitSaveFailure?.(); } catch { /* Reporting must never change a save outcome. */ }
  }
  // The queue can hit its deadline while an embedding provider ignores cancellation.
  const { abortSignal } = params.context;
  if (explicitSavesPending && params.onExplicitSaveFailure)
    abortSignal.addEventListener("abort", reportUnfinishedSave, { once: true });
  try {
    params.context.abortSignal.throwIfAborted();
    const bounded = params.candidates.slice(0, MAX_LEARNING_DECISIONS);
    const initial = bounded.some(isUnreinforcedZero) ? await params.repository.read() : undefined;
    const now = (params.now ?? (() => new Date()))().getTime();
    const prepared = prepareMemoryCandidates(bounded, initial
      ? (candidate, key) => isUnreinforcedZero(candidate) && !hasActiveContent(initial, key, now)
      : undefined);
    const overflow = Math.max(0, params.candidates.length - MAX_LEARNING_DECISIONS);
    rejectedExplicitSave = prepared.rejectedExplicitSave || params.candidates.slice(MAX_LEARNING_DECISIONS).some(isExplicitSave);
    const explicit = prepared.candidates.filter(isExplicitSave);
    explicitSavesPending = explicit.length > 0;
    if (prepared.candidates.length === 0 && !prepared.hasExcludedFact) {
      return completeCandidateProcessing(params, startedAt, {
        proposedCount: params.candidates.length,
        acceptedCount: 0,
        rejectedCount: prepared.rejectedCount + overflow,
        duplicateCount: prepared.duplicateCount,
      });
    }
    duplicateCount = prepared.duplicateCount;
    // Even an empty batch must use the original source and expiry of the filtered proposals.
    const evidence = conversationEvidence(initial ? bounded : prepared.candidates, params.context, now);
    assertConversationReviewCause({ kind: "conversation_memory_review", evidence }, now);
    // Explicit saves commit individually. A changed target invalidates only proposals bound to it.
    const conflicts = new Map<string, LongTermMemoryManagementError>();
    for (const candidate of explicit) {
      params.context.abortSignal.throwIfAborted();
      const target = candidate.assessment?.target;
      const key = target && `${target.kind}:${target.id}`;
      if (key && conflicts.has(key)) continue;
      try {
        const saved = await saveExplicitlyRequestedMemory(params, candidate);
        if (saved) acceptedCount += 1;
        else duplicateCount += 1;
      } catch (error) {
        if (!key || !isTargetConflict(error, target.id)) throw error;
        conflicts.set(key, error);
      }
    }
    // Keep partial failure visible and leave the separate automatic batch untouched.
    const [conflict] = conflicts.values();
    if (conflict) throw conflict;
    explicitSavesPending = false;
    let automaticRejected = 0;
    const automatic = prepared.candidates.filter((candidate) => !isExplicitSave(candidate));
    // Empty decisions still use the normal batch receipt so replay cannot downgrade a later candidate.
    if (automatic.length > 0 || prepared.hasExcludedFact) {
      const review = prepareConversationDecisions({ candidates: automatic, snapshot: await params.repository.read(), now });
      automaticRejected = review.rejectedCount;
      const persisted = await params.learning.apply({
        batchId: conversationMemoryBatchId(params.context),
        batchExpiresAt: new Date(Date.parse(evidence.observedAt) + 86_400_000).toISOString(),
        environmentId: "conversation", observations: [],
        cause: { kind: "conversation_memory_review", evidence },
        context: review.knowledge, decisions: review.decisions,
        policy: await params.learning.policy(), abortSignal: params.context.abortSignal,
      });
      acceptedCount += persisted.candidateIds.length + persisted.recordIds.length;
      duplicateCount += review.duplicateCount;
    }
    return completeCandidateProcessing(params, startedAt, {
      proposedCount: params.candidates.length,
      acceptedCount,
      rejectedCount: prepared.rejectedCount + overflow + automaticRejected,
      duplicateCount,
    });
  } catch (error) {
    if (params.context.abortSignal.aborted) {
      throw error;
    }
    return failCandidateProcessing(
      params,
      startedAt,
      classifyMemoryFailure(error),
      acceptedCount,
      duplicateCount,
    );
  } finally {
    abortSignal.removeEventListener("abort", reportUnfinishedSave);
    reportUnfinishedSave();
  }
}

function isExplicitSave(candidate: MemoryCandidate): boolean {
  return candidate.assessment?.explicitlyRequested === true;
}

function isTargetConflict(error: unknown, id: string): error is LongTermMemoryManagementError {
  return error instanceof LongTermMemoryManagementError && error.memoryId === id &&
    (error.code === "long_term_memory_management_conflict" || error.code === "long_term_memory_management_not_found");
}

async function saveExplicitlyRequestedMemory(
  params: Pick<Parameters<typeof processMemoryCandidates>[0], "repository" | "management" | "context">,
  candidate: MemoryCandidate,
): Promise<boolean> {
  const snapshot = await params.repository.read();
  const key = normalizeMemoryText(candidate.content);
  const exact = snapshot.records.find((record) => normalizeMemoryText(record.content) === key);
  const target = candidate.assessment?.target;
  const supersedesCandidate = target?.kind === "candidate"
    ? { id: target.id, revision: Number(target.version) } : undefined;
  const alreadyProtectedWithoutCandidate = exact && !canAutomaticallyManageMemory(exact) && !supersedesCandidate;
  if (alreadyProtectedWithoutCandidate) return false;
  const updateTarget = exact ?? (target?.kind === "memory" ? snapshot.records.find((record) => record.id === target.id) : undefined);
  if (target?.kind === "memory" && !updateTarget)
    throw new LongTermMemoryManagementError("long_term_memory_management_not_found", { memoryId: target.id });
  const { sessionId, requestId, abortSignal } = params.context;
  const context = { abortSignal, debugRequestId: requestId, [CONVERSATION_WRITE_OWNER]: { sessionId, requestId } };
  if (updateTarget) {
    const confirmsStoredFact = exact?.id === updateTarget.id;
    if (!confirmsStoredFact && (!canAutomaticallyManageMemory(updateTarget) || updateTarget.updatedAt !== target?.version))
      throw new LongTermMemoryManagementError("long_term_memory_management_conflict", { memoryId: updateTarget.id });
    await params.management.update({
      id: updateTarget.id, expectedUpdatedAt: updateTarget.updatedAt,
      content: candidate.content, tags: mergeMemoryTags(updateTarget.tags, candidate.tags),
      ...(supersedesCandidate ? { supersedesCandidate } : {}),
      context,
    });
    return true;
  }
  await params.management.create({
    content: candidate.content, tags: candidate.tags, source: "management_api",
    ...(supersedesCandidate ? { supersedesCandidate } : {}),
    context,
  });
  return true;
}

type CandidateCounts = Pick<
  MemoryCandidateProcessingResult,
  "proposedCount" | "acceptedCount" | "rejectedCount" | "duplicateCount"
>;

function completeCandidateProcessing(
  params: Pick<Parameters<typeof processMemoryCandidates>[0], "context">,
  startedAt: number,
  counts: CandidateCounts,
): MemoryCandidateProcessingResult {
  const durationMs = Date.now() - startedAt;
  traceLongTermMemoryOperation({
    operation: "save",
    outcome: "completed",
    requestId: params.context.requestId,
    durationMs,
    counts,
  });
  return Object.freeze({ available: true, ...counts });
}

function failCandidateProcessing(
  params: Pick<
    Parameters<typeof processMemoryCandidates>[0],
    "context" | "candidates"
  >,
  startedAt: number,
  reason: string,
  acceptedCount: number,
  duplicateCount: number,
): MemoryCandidateProcessingResult {
  const durationMs = Date.now() - startedAt;
  const counts = {
    proposedCount: params.candidates.length,
    acceptedCount,
    rejectedCount: Math.max(0, params.candidates.length - acceptedCount - duplicateCount),
    duplicateCount,
  };
  traceLongTermMemoryOperation({
    operation: "save",
    outcome: "failed",
    requestId: params.context.requestId,
    durationMs,
    counts,
    reason,
  });
  return Object.freeze({ available: false, ...counts, reason });
}
