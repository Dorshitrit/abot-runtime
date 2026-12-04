import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { projectCompactionSourceInput } from "../compaction-source-input.js";
import { createContextAdmissionError, resolveRequestBudgetInputTokens } from "../request-context-budget.js";
import { assertValidSemanticCompactionCheckpoint, type SemanticCompactionCandidate, type SemanticCompactionSource } from "../semantic-compaction/contracts.js";
import type { SemanticCompactionGenerationParams } from "../semantic-compaction/generation-contracts.js";
import { doesSuperCheckpointFit, type prepareSuperCheckpointBudget } from "./checkpoint-budget.js";
import { createSuperContinuation, SUPER_CONTINUATION_MAX_CHARACTERS } from "./continuation.js";
import { superFoldedDigestHeader } from "./source-fold.js";
import { trySuperCapacityFold } from "./capacity-fold.js";
import { fitSuperCheckpointExcerpts } from "./checkpoint-excerpts.js";

type RepairInput = Readonly<{
  params: SemanticCompactionGenerationParams;
  candidate: SemanticCompactionCandidate;
  sources: readonly SemanticCompactionSource[];
  sourceCharacterLimits: readonly number[];
  budget: Awaited<ReturnType<typeof prepareSuperCheckpointBudget>>["budget"];
  floor: Awaited<ReturnType<typeof prepareSuperCheckpointBudget>>["floor"];
  lastHandoffInput: string | undefined;
}>;

/** Re-fold each source at most once, stopping as soon as the bound consumer can resume. */
export async function repairSuperConsumerEnvelope(input: RepairInput): Promise<SemanticCompactionCandidate | undefined> {
  const { params, candidate, sources, budget, floor } = input;
  const assess = params.assessCheckpointProjection;
  if (!assess || !floor) return undefined;
  let measured = await assess(candidate);
  if (measured.fits) return undefined;
  const rejected = createContextAdmissionError("context_compaction_envelope_exceeds_available_input", budget.consumer, measured);
  const assertSameMeasurement = (assessment: typeof measured) => {
    if ((assessment.budget.measuredInputTokens === undefined) !== (measured.budget.measuredInputTokens === undefined))
      throw rejected;
  };
  assertSameMeasurement(floor);
  const floorTokens = resolveRequestBudgetInputTokens(floor.budget);

  const ratio = Math.max(0, measured.budget.availableInputTokens - floorTokens) /
    Math.max(1, resolveRequestBudgetInputTokens(measured.budget) - floorTokens);
  const handoff = candidate.continuation.currentState;
  const handoffLimit = Math.max(1, Math.min(SUPER_CONTINUATION_MAX_CHARACTERS, Math.floor(handoff.length * ratio)));
  const reductions = candidate.sourceDigests.map(({ digest }, index) => {
    const minimumTarget = superFoldedDigestHeader(projectCompactionSourceInput(sources[index]!)).length + 2;
    const maxCharacters = Math.max(minimumTarget, Math.min(input.sourceCharacterLimits[index]!, Math.floor(digest.length * ratio)));
    const rewriteHandoff = index === sources.length - 1 && handoffLimit < handoff.length;
    const saving = Math.max(0, digest.length - maxCharacters) + (rewriteHandoff ? handoff.length - handoffLimit : 0);
    return { index, maxCharacters, rewriteHandoff, saving };
  }).filter(({ saving }) => saving > 0).sort((a, b) => b.saving - a.saving);

  const steering = resolveRequestSteeringInbox(params.request.requestSteering);
  const assertCurrent = () => {
    params.request.abortSignal.throwIfAborted();
    assertBoundModelStepSteeringCurrent(steering, params.boundSteeringVersion);
  };
  let replacement = candidate;
  let unchanged = 0;
  for (const { index, maxCharacters, rewriteHandoff } of reductions) {
    assertCurrent();
    const source = sources[index]!;
    const folded = await trySuperCapacityFold({
      request: params.request,
      currentRequest: params.request.prompt,
      assignment: { ...params.binding, preservationObjective: params.preservationObjective },
      source: projectCompactionSourceInput(source), maxCharacters,
      allowIntermediateJoins: true, allowTightDigestTarget: true,
      boundSteeringVersion: params.boundSteeringVersion,
      ...(rewriteHandoff ? { previousContinuation: input.lastHandoffInput, continuationMaxCharacters: handoffLimit } : {}),
      onProgress: progress => params.onProgress?.({ ...progress, unit: "sources",
        completedUnits: sources.length, totalUnits: sources.length }),
    }, assertCurrent);
    if (!folded) break;
    assertCurrent();
    const digests = [...replacement.sourceDigests];
    if (digests[index]!.digest.length > maxCharacters)
      digests[index] = Object.freeze({ ...digests[index]!, digest: folded.digest });
    const updated = Object.freeze({ ...replacement, sourceDigests: Object.freeze(digests),
      continuation: folded.continuation ? createSuperContinuation(folded.continuation) : replacement.continuation });
    assertValidSemanticCompactionCheckpoint(updated);
    const assessment = await assess(updated);
    assertCurrent();
    assertSameMeasurement(assessment);
    if (resolveRequestBudgetInputTokens(assessment.budget) >= resolveRequestBudgetInputTokens(measured.budget)) {
      if (++unchanged >= 2) break;
      continue;
    }
    unchanged = 0;
    replacement = updated;
    measured = assessment;
    if (measured.fits && await doesSuperCheckpointFit(params, replacement, budget)) return replacement;
  }
  const excerpt = await fitSuperCheckpointExcerpts(replacement, sources, async checkpoint => {
    assertCurrent();
    const assessment = await assess(checkpoint);
    assertCurrent();
    assertSameMeasurement(assessment);
    return assessment.fits && resolveRequestBudgetInputTokens(assessment.budget) < resolveRequestBudgetInputTokens(measured.budget) &&
      await doesSuperCheckpointFit(params, checkpoint, budget);
  });
  if (excerpt) return excerpt;
  if (measured.fits) throw new Error("context_compaction_checkpoint_tokens_exceeded");
  throw createContextAdmissionError("context_compaction_envelope_exceeds_available_input", budget.consumer, measured);
}
