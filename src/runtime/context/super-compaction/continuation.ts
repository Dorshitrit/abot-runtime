import { PROVIDER_CONTEXT_OVERFLOW, providerContextOverflowMarker } from "../../../model-gateway/protocol/provider-context-overflow.js";
import { MODEL_STEPS } from "../../../shared/model-steps.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { selectLargestFittingPrefix } from "../compaction-batching.js";
import { ModelInputBudgetExceededError } from "../request-context-budget.js";
import type {
  SemanticCompactionContinuation,
  SemanticCompactionSource,
} from "../semantic-compaction/contracts.js";
import type { SemanticCompactionGenerationParams } from "../semantic-compaction/generation-contracts.js";
import {
  createSemanticCompactionSourceSlice,
  projectSemanticCompactionUtf8Boundaries,
  type SemanticCompactionSourceSlice,
} from "../semantic-compaction/chunking.js";
import { createSuperCompactionCapsule } from "./capsule.js";
import {
  doesSuperCompactionStageFit,
  invokeSuperContinuationText,
} from "./model-call.js";

export const SUPER_CONTINUATION_MAX_CHARACTERS = 1_000;

export function createSuperContinuation(
  currentState: string,
): SemanticCompactionContinuation {
  return Object.freeze({
    format: "raw_handoff_v1",
    completed: [],
    currentState,
    findings: [],
    evidenceRefs: [],
    artifacts: [],
    decisions: [],
    failedApproaches: [],
    openWork: [],
    blockers: [],
    nextStep:
      "Continue under the active assignment and canonical role state; consult the source digests and their limits.",
  });
}

/** Update the handoff for consecutive verbatim receipts in their original order. */
export async function continueSuperRetainedSources(
  params: SemanticCompactionGenerationParams,
  sources: readonly SemanticCompactionSource[],
  previousContinuation: string | undefined,
  onProgress: (completed: number) => void,
) {
  const { request, boundSteeringVersion } = params;
  const steering = resolveRequestSteeringInbox(request.requestSteering);
  let remaining = sources.map(wholeSourceSlice);
  let batchLimit = remaining.length;
  let handoff = previousContinuation;
  let lastHandoffInput: string | undefined;
  const input = (slices: readonly SemanticCompactionSourceSlice[]) => ({
    request,
    boundSteeringVersion,
    maxCharacters: SUPER_CONTINUATION_MAX_CHARACTERS,
    baseMessages: createSuperCompactionCapsule({
      currentRequest: request.prompt,
      assignment: { ...params.binding, preservationObjective: params.preservationObjective },
      previousContinuation: handoff,
      ...(slices.length === 1 ? { sourceSlice: slices[0]! } : { sourceSlices: slices }),
    }),
  });
  const fits = (slices: readonly SemanticCompactionSourceSlice[]) => {
    request.abortSignal.throwIfAborted();
    assertBoundModelStepSteeringCurrent(steering, boundSteeringVersion);
    return doesSuperCompactionStageFit({ ...input(slices), stage: "continuation" });
  };
  while (remaining.length) {
    const candidate = remaining.slice(0, batchLimit);
    const batch = await fits(candidate) ? candidate : await selectLargestFittingPrefix({
      entries: candidate.slice(0, -1), fits,
    });
    if (!batch.length) throw new Error("super_compaction_continuation_input_exceeds_budget");
    let updated: string;
    try {
      updated = await invokeSuperContinuationText(input(batch));
    } catch (error) {
      // Exact admission or the provider may reject a group that passed the estimate.
      const tooLarge = error instanceof ModelInputBudgetExceededError
        ? error.modelStep === MODEL_STEPS.SUPER_COMPACTION_CONTINUATION
        : providerContextOverflowMarker(error) === PROVIDER_CONTEXT_OVERFLOW;
      if (!tooLarge || batch.length === 1) throw error;
      batchLimit = Math.floor(batch.length / 2);
      continue;
    }
    // A later envelope repair revisits only the last source. Preserve its peers' facts.
    lastHandoffInput = batch.length === 1 ? handoff : updated;
    handoff = updated;
    remaining = remaining.slice(batch.length);
    onProgress(sources.length - remaining.length);
  }
  return { handoff, lastHandoffInput };
}

function wholeSourceSlice(source: SemanticCompactionSource) {
  const boundaries = projectSemanticCompactionUtf8Boundaries(source.content);
  return createSemanticCompactionSourceSlice({
    source,
    boundaries,
    startBoundaryIndex: 0,
    endBoundaryIndex: boundaries.length - 1,
  });
}
