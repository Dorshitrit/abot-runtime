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
import { buildMinimalSemanticCompactionInstructions, MINIMAL_COMPACTION_EVIDENCE_REQUIREMENTS } from "./minimal-instructions.js";
import { bindSemanticCompactionSourceSlots } from "./source-slots.js";
import { resolvePriorCompactionSourceDigests } from "./inherited-source-digests.js";
import { projectOwnedCompactionSourceInput } from "../compaction-source-input.js";

export type SemanticCompactionFoldState = Readonly<{
  continuation: SemanticCompactionContinuation;
  sourceDigests: readonly SemanticCompactionDigest[];
  coveredThroughByte: number;
}>;

export function buildSemanticCompactionMessages(
  params: SemanticCompactionGenerationParams,
): ChatMessage[] {
  return [
    Object.freeze({
      role: "system" as const,
      content: resolveGenerationInstructions(params),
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
        ...(resolvePriorCompactionSourceDigests(params).length > 0
          ? {
              previousSourceDigests: bindSemanticCompactionSourceSlots(
                resolvePriorCompactionSourceDigests(params),
              ),
            }
          : {}),
        newSources: bindSemanticCompactionSourceSlots(
          params.sources.map((source) => projectOwnedCompactionSourceInput(source, params.projectSourceInput)),
          resolvePriorCompactionSourceDigests(params).length,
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

/** Exhausted EA slice retry. Runtime retains the other source digests. */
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
        ...MINIMAL_COMPACTION_EVIDENCE_REQUIREMENTS,
        ...executionObservationCoverageInstructions(params.binding.allowedConsumers),
        "Return continuation and a sourceDigests object containing only sourceSlice.sourceKey. Write a cumulative digest of this source's earlier supplied ranges and its new contiguous range. The runtime retains every other source digest.",
        "The range and its hash cover the supplied UTF-8 bytes. The runtime binds the key to its canonical source. Preserve source-specific requirements, identifiers and their task-relevant relationships in the digest.",
        "Update the rolling continuation from previousContinuation and the supplied evidence. Preserve settled facts relevant to the assignment, reconcile changes supported by this range, and record coverage limits. Fill open work or next step only from recorded unresolved work.",
        "The token allowance covers the assembled checkpoint including the retained digests. Use the available space for this source's evidence and the continuation.",
        ...(params.projectionRepair ? [
          `The runtime will measure the complete consumer input against its repair target of ${params.projectionRepair.targetInputTokens} tokens.`,
        ] : []),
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

function resolveGenerationInstructions(params: SemanticCompactionGenerationParams): string {
  if (params.projectionRepair) return [
    buildMinimalSemanticCompactionInstructions(params.projectionRepair),
    ...executionObservationCoverageInstructions(params.binding.allowedConsumers),
  ].join("\n");
  return resolveSemanticCompactionInstructions(params.binding.allowedConsumers);
}
