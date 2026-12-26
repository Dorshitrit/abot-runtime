import type { ChatMessage } from "../../../model-gateway/types.js";
import type {
  SemanticCompactionContinuation,
  SemanticCompactionDigest,
} from "./contracts.js";
import type { SemanticCompactionSourceSlice } from "./chunking.js";
import type { SemanticCompactionGenerationParams } from "./generation-contracts.js";
import { hasExclusiveExecutionCompactionConsumers } from "./continuation-contract.js";
import { SEMANTIC_COMPACTION_EVIDENCE_SCOPE } from "./evidence-scope.js";
import { executionObservationCoverageInstructions, resolveSemanticCompactionInstructions } from "./execution-evidence-instructions.js";
import { buildMinimalSemanticCompactionInstructions, COMPACTION_UPDATE_INSTRUCTIONS } from "./minimal-instructions.js";
import { bindSemanticCompactionSourceSlots } from "./source-slots.js";
import { resolvePriorCompactionSourceDigests, retainedCompactionDigests } from "./inherited-source-digests.js";
import { projectOwnedCompactionSourceInput } from "../compaction-source-input.js";

export type SemanticCompactionFoldState = Readonly<{
  continuation: SemanticCompactionContinuation;
  sourceDigests: readonly SemanticCompactionDigest[];
  coveredThroughByte: number;
}>;

export function buildSemanticCompactionMessages(
  params: SemanticCompactionGenerationParams,
): ChatMessage[] {
  const prior = resolvePriorCompactionSourceDigests(params);
  const update = retainedCompactionDigests(params).length > 0;
  return [
    Object.freeze({
      role: "system" as const,
      content: resolveGenerationInstructions(params, update),
    }),
    Object.freeze({
      role: "user" as const,
      content: JSON.stringify({
        kind: "runtime_semantic_compaction_input_v2",
        evidenceScope: SEMANTIC_COMPACTION_EVIDENCE_SCOPE,
        currentRequest: params.request.prompt,
        active: projectActiveAssignment(params),
        ...(params.previous
          ? { previousContinuation: params.previous.continuation }
          : {}),
        ...(prior.length && !update
          ? { previousSourceDigests: bindSemanticCompactionSourceSlots(prior) }
          : {}),
        newSources: bindSemanticCompactionSourceSlots(
          params.sources.map((source) => projectOwnedCompactionSourceInput(source, params.projectSourceInput)),
          prior.length,
        ),
      }),
    }),
  ];
}

export function buildSemanticCompactionSliceMessages(
  params: SemanticCompactionGenerationParams,
  slice: SemanticCompactionSourceSlice,
  state: SemanticCompactionFoldState | undefined,
): ChatMessage[] {
  return [
    Object.freeze({
      role: "system" as const,
      content: [
        resolveGenerationInstructions(params),
        "The supplied source is one exact contiguous UTF-8 range of the full compactor input representation; its ranges and hashes describe those supplied bytes, while the runtime binds each returned sourceKey to the original canonical source identity.",
        "Return all replacement source digests and one replacement continuation. For the sliced source, preserve every previously supplied range plus this range; do not treat ranges as separate sources. partialSourceFold is the latest summary of the covered ranges and replaces the older checkpoint for this generation.",
      ].join("\n"),
    }),
    Object.freeze({
      role: "user" as const,
      content: JSON.stringify({
        kind: "runtime_semantic_compaction_slice_input_v1",
        evidenceScope: SEMANTIC_COMPACTION_EVIDENCE_SCOPE,
        currentRequest: params.request.prompt,
        active: projectActiveAssignment(params),
        ...(resolvePriorCompactionSourceDigests(params).length > 0 && !state
          ? {
              previousCheckpoint: {
                ...(params.previous
                  ? { continuation: params.previous.continuation }
                  : {}),
                sourceDigests: bindSemanticCompactionSourceSlots(
                  resolvePriorCompactionSourceDigests(params),
                ),
              },
            }
          : {}),
        ...(state
          ? {
              partialSourceFold: {
                coveredThroughByte: state.coveredThroughByte,
                continuation: state.continuation,
                sourceDigests: bindSemanticCompactionSourceSlots(
                  state.sourceDigests,
                ),
              },
            }
          : {}),
        sourceSlice: bindSemanticCompactionSourceSlots(
          [slice],
          resolvePriorCompactionSourceDigests(params).length,
        )[0],
      }),
    }),
  ];
}

/** Only the active source accumulates evidence across ranges. */
export function buildSemanticCompactionSliceUpdateMessages(
  params: SemanticCompactionGenerationParams,
  slice: SemanticCompactionSourceSlice,
  state: SemanticCompactionFoldState | undefined,
  sourceKeyOffset: number,
): ChatMessage[] {
  const previousContinuation = state?.continuation ?? params.previous?.continuation;
  const currentDigest = state?.sourceDigests[sourceKeyOffset];
  return [
    {
      role: "system",
      content: [
        resolveGenerationInstructions(params, true),
        "Use only sourceSlice.sourceKey. Combine partialSourceFold with this range in one digest. Keep exact identifiers, constraints and coverage limits.",
      ].join("\n"),
    },
    {
      role: "user",
      content: JSON.stringify({
        kind: "runtime_semantic_compaction_slice_update_v1",
        evidenceScope: SEMANTIC_COMPACTION_EVIDENCE_SCOPE,
        currentRequest: params.request.prompt,
        active: projectActiveAssignment(params),
        ...(previousContinuation ? { previousContinuation } : {}),
        ...(state && currentDigest ? {
          partialSourceFold: {
            coveredThroughByte: state.coveredThroughByte,
            sourceDigests: bindSemanticCompactionSourceSlots([currentDigest], sourceKeyOffset),
          },
        } : {}),
        sourceSlice: bindSemanticCompactionSourceSlots([slice], sourceKeyOffset)[0],
      }),
    },
  ];
}

/** Link only in model input. Binding and checkpoint validation use the exact objective. */
export function projectPreservationObjective({ request, preservationObjective }: SemanticCompactionGenerationParams) {
  // The reference adds "Ref" to the key. Keep short requests inline.
  if (preservationObjective === request.prompt && preservationObjective.length > "Ref".length + "currentRequest".length) {
    return { preservationObjectiveRef: "currentRequest" } as const;
  }
  return { preservationObjective };
}

function projectActiveAssignment(params: SemanticCompactionGenerationParams) {
  return {
    roleId: params.binding.roleId,
    callId: params.binding.callId,
    ...projectPreservationObjective(params),
    allowedConsumers: params.binding.allowedConsumers,
    ...(params.laterRecordedResultCount !== undefined && hasExclusiveExecutionCompactionConsumers(params.binding.allowedConsumers)
      ? { laterRecordedResultCount: params.laterRecordedResultCount }
      : {}),
  };
}

function resolveGenerationInstructions(params: SemanticCompactionGenerationParams, update = false): string {
  if (params.projectionRepair) return [
    buildMinimalSemanticCompactionInstructions(params.projectionRepair, update),
    ...executionObservationCoverageInstructions(params.binding.allowedConsumers),
  ].join("\n");
  const instructions = resolveSemanticCompactionInstructions(params.binding.allowedConsumers);
  return update ? [instructions, COMPACTION_UPDATE_INSTRUCTIONS].join("\n") : instructions;
}
