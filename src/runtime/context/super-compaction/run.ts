import { projectSuperContinuation } from "./continuation-projection.js";
import {
  assertValidSemanticCompactionCheckpoint,
  type SemanticCompactionCandidate,
  type SemanticCompactionDigest,
} from "../semantic-compaction/contracts.js";
import type { SemanticCompactionGenerationParams } from "../semantic-compaction/generation-contracts.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { prepareSuperCheckpointBudget, type SuperCompactionSourcePlan } from "./checkpoint-budget.js";
import { fitSuperRetainedDigests } from "./retained-digests.js";
import {
  continueSuperRetainedSources,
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
  const report = (completedUnits: number) =>
    params.onProgress?.({ step: "processing", unit: "sources", completedUnits, totalUnits: sources.length });
  while (sourceDigests.length < sourcePlans.length) {
    const index = sourceDigests.length;
    params.request.abortSignal.throwIfAborted();
    report(index);
    const existing = params.previous?.sourceDigests[index];
    if (existing) {
      sourceDigests.push(existing);
      report(index + 1);
      continue;
    }
    const plan = sourcePlans[index]!;
    if (canRetain(plan)) {
      let end = index + 1;
      while (end < sourcePlans.length && canRetain(sourcePlans[end]!)) end++;
      const retained = sourcePlans.slice(index, end);
      ({ handoff, lastHandoffInput } = await continueSuperRetainedSources(
        params, retained.map(row => row.modelInput), handoff, completed => report(index + completed),
      ));
      for (const { source, modelInput } of retained) {
        sourceDigests.push(Object.freeze({
          sourceRef: source.sourceRef,
          sourceFingerprint: source.sourceFingerprint,
          digest: RETAINED_PREFIX + modelInput.content + RETAINED_SUFFIX,
        }));
      }
      continue;
    }
    const { source, modelInput, maxCharacters } = plan;
    lastHandoffInput = handoff;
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
    report(index + 1);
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

function canRetain(plan: SuperCompactionSourcePlan): boolean {
  return plan.writingCharacters + RETAINED_PREFIX.length + RETAINED_SUFFIX.length <= plan.maxCharacters;
}
