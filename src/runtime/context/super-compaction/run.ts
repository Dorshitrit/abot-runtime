import { projectSuperContinuation } from "./continuation-projection.js";
import {
  assertValidSemanticCompactionCheckpoint,
  type SemanticCompactionCandidate,
  type SemanticCompactionDigest,
} from "../semantic-compaction/contracts.js";
import type { SemanticCompactionGenerationParams } from "../semantic-compaction/generation-contracts.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { prepareSuperCheckpointBudget } from "./checkpoint-budget.js";
import { fitSuperRetainedDigests } from "./retained-digests.js";
import {
  continueSuperRetainedSource,
  createSuperContinuation,
  SUPER_CONTINUATION_MAX_CHARACTERS,
} from "./continuation.js";
import { foldSuperCompactionSource } from "./source-fold.js";
import { prepareSuperSourceInventory } from "./source-inventory.js";
import { repairSuperConsumerEnvelope } from "./consumer-envelope-repair.js";
import { RETAINED_PREFIX, RETAINED_SUFFIX } from "./checkpoint-excerpts.js";

/** SUPER authors bounded ranges; the shared controller alone projects and commits. */
export async function generateSuperCompactionCandidate(
  params: SemanticCompactionGenerationParams,
): Promise<SemanticCompactionCandidate> {
  const steering = resolveRequestSteeringInbox(params.request.requestSteering);
  assertBoundModelStepSteeringCurrent(steering, params.boundSteeringVersion);
  const sources = prepareSuperSourceInventory(params);
  const { budget, sourcePlans, floor } = await prepareSuperCheckpointBudget(
    params,
    sources,
  );
  const sourceDigests: SemanticCompactionDigest[] = [];
  let handoff = params.previous
    ? projectSuperContinuation(params.previous.continuation).text
    : undefined;
  let lastHandoffInput: string | undefined;
  for (const [index, plan] of sourcePlans.entries()) {
    params.request.abortSignal.throwIfAborted();
    params.onProgress?.({ step: "processing", unit: "sources", completedUnits: index, totalUnits: sources.length });
    const { source, modelInput, maxCharacters } = plan;
    const existing = params.previous?.sourceDigests[index];
    if (existing) {
      sourceDigests.push(existing);
      params.onProgress?.({ step: "processing", unit: "sources", completedUnits: index + 1, totalUnits: sources.length });
      continue;
    }
    lastHandoffInput = handoff;
    if (plan.writingCharacters + RETAINED_PREFIX.length + RETAINED_SUFFIX.length <= maxCharacters) {
      sourceDigests.push(
        Object.freeze({
          sourceRef: source.sourceRef,
          sourceFingerprint: source.sourceFingerprint,
          digest: RETAINED_PREFIX + modelInput.content + RETAINED_SUFFIX,
        }),
      );
      handoff = await continueSuperRetainedSource(params, modelInput, handoff);
      params.onProgress?.({ step: "processing", unit: "sources", completedUnits: index + 1, totalUnits: sources.length });
      continue;
    }
    const folded = await foldSuperCompactionSource({
      request: params.request,
      onProgress: (progress) => params.onProgress?.({
        ...progress, unit: "sources", completedUnits: index, totalUnits: sources.length,
      }),
      currentRequest: params.request.prompt,
      assignment: {
        ...params.binding,
        preservationObjective: params.preservationObjective,
      },
      source: modelInput,
      maxCharacters,
      allowIntermediateJoins: true,
      boundSteeringVersion: params.boundSteeringVersion,
      previousContinuation: handoff,
      continuationMaxCharacters: SUPER_CONTINUATION_MAX_CHARACTERS,
    });
    params.onProgress?.({ step: "processing", unit: "sources", completedUnits: index + 1, totalUnits: sources.length });
    handoff = folded.continuation;
    const digest = folded.digest;
    sourceDigests.push(
      Object.freeze({
        sourceRef: source.sourceRef,
        sourceFingerprint: source.sourceFingerprint,
        digest,
      }),
    );
  }
  if (!handoff) throw new Error("super_compaction_continuation_empty");
  const continuation = createSuperContinuation(handoff);
  const candidate: SemanticCompactionCandidate = Object.freeze({
    ...params.binding,
    kind: "runtime_semantic_compaction_checkpoint_v2",
    scopeId: params.scopeId,
    sourceRevision: params.sourceRevision,
    sourceDigests: Object.freeze(sourceDigests),
    continuation,
  });
  assertValidSemanticCompactionCheckpoint(candidate);
  const repaired = await repairSuperConsumerEnvelope({
    params, candidate, sourcePlans, budget, floor, lastHandoffInput,
  });
  const fitted = repaired ?? await fitSuperRetainedDigests(params, candidate, sourcePlans, budget);
  assertBoundModelStepSteeringCurrent(steering, params.boundSteeringVersion);
  return fitted;
}
