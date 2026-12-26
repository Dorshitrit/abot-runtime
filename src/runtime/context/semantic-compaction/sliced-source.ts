import { invokeSemanticCompactionFold } from "./candidate-invocation.js";
import { traceDebug } from "../../observability/debug-logger.js";
import { projectOwnedCompactionSourceInput } from "../compaction-source-input.js";
import {
  createSemanticCompactionSourceSlice,
  projectSemanticCompactionUtf8Boundaries,
  type SemanticCompactionSourceSlice,
} from "./chunking.js";
import {
  assertValidSemanticCompactionCheckpoint,
  CONTEXT_COMPACTION_MODEL_STEP,
  type SemanticCompactionCandidate,
  type SemanticCompactionSource,
} from "./contracts.js";
import { createSemanticCompactionFormat } from "./format.js";
import { assessSemanticCompactionMessagesForAdmission } from "./generation-admission.js";
import type { SemanticCompactionGenerationParams } from "./generation-contracts.js";
import {
  buildSemanticCompactionSliceMessages,
  buildSemanticCompactionSliceUpdateMessages,
  type SemanticCompactionFoldState,
} from "./generation-input.js";
import {
  resolveCutSourceRetryEndBoundary,
  resolveOutputIncompleteRetryEndBoundary,
  type OutputIncompleteBatchRetry,
} from "./output-incomplete-retry.js";
import { assessSemanticCompactionRepairHeadroom, SEMANTIC_COMPACTION_SLICE_VALIDATION } from "./repair-headroom.js";
import { prepareReplacementCompactionBudget } from "./replacement-budget.js";

export async function generateSemanticCompactionSlicedSource(
  params: SemanticCompactionGenerationParams,
  source: SemanticCompactionSource,
  cutWholeSource?: OutputIncompleteBatchRetry["cutWholeSource"],
): Promise<SemanticCompactionCandidate> {
  const inputSource = projectOwnedCompactionSourceInput(source, params.projectSourceInput);
  const boundaries = projectSemanticCompactionUtf8Boundaries(inputSource.content);
  if (boundaries.length < 2) {
    throw new Error("context_compaction_source_slice_empty");
  }
  let startBoundaryIndex = 0;
  let state: SemanticCompactionFoldState | undefined;
  let outputIncompleteRetryEndBoundaryIndex = resolveCutSourceRetryEndBoundary(cutWholeSource, boundaries.length);
  while (startBoundaryIndex < boundaries.length - 1) {
    let low = startBoundaryIndex + 1;
    let high = outputIncompleteRetryEndBoundaryIndex ?? boundaries.length - 1;
    let selected:
      | Readonly<{
          endBoundaryIndex: number;
          slice: SemanticCompactionSourceSlice;
          prepared: Awaited<
            ReturnType<typeof prepareSemanticCompactionSliceInputForAdmission>
          >;
        }>
      | undefined;
    while (low <= high) {
      const endBoundaryIndex = Math.floor((low + high) / 2);
      const slice = createSemanticCompactionSourceSlice({
        source: inputSource,
        boundaries,
        startBoundaryIndex,
        endBoundaryIndex,
      });
      const prepared = await prepareSemanticCompactionSliceInputForAdmission(
        params,
        slice,
        state,
      );
      if (prepared.repairHeadroom.fits) {
        selected = Object.freeze({ endBoundaryIndex, slice, prepared });
        low = endBoundaryIndex + 1;
      } else {
        high = endBoundaryIndex - 1;
      }
    }
    if (!selected) {
      throw new Error("context_compaction_source_slice_exceeds_budget");
    }
    params.onProgress?.({ step: "processing", completedBytes: selected.slice.range.startByte, totalBytes: selected.slice.range.totalBytes });
    let generated: Awaited<ReturnType<typeof invokeSemanticCompactionFold>>;
    try {
      generated = await invokeSemanticCompactionFold(
        params, selected.prepared, SEMANTIC_COMPACTION_SLICE_VALIDATION, selected.slice,
      );
    } catch (error: unknown) {
      const retryEndBoundaryIndex = resolveOutputIncompleteRetryEndBoundary({
        error,
        startBoundaryIndex,
        selectedEndBoundaryIndex: selected.endBoundaryIndex,
        retryAlreadySelected:
          outputIncompleteRetryEndBoundaryIndex !== undefined,
      });
      if (retryEndBoundaryIndex !== undefined) {
        traceDebug("runtime.context.compaction", "source_slice.repartitioned", {
          requestId: params.request.requestId,
          modelStep: CONTEXT_COMPACTION_MODEL_STEP,
          scopeId: params.scopeId,
          sourceRef: source.sourceRef,
          reason: "output_incomplete",
          previousStartByte: selected.slice.range.startByte,
          previousEndByteExclusive: selected.slice.range.endByteExclusive,
          retryEndByteExclusive: boundaries[retryEndBoundaryIndex]!.byteOffset,
        });
        outputIncompleteRetryEndBoundaryIndex = retryEndBoundaryIndex;
        continue;
      }
      params.request.abortSignal.throwIfAborted();
      throw error;
    }
    // A measured repair may have shortened an earlier digest. Keep that verified
    // prefix for the next range without asking the model to write it again.
    const { retained } = selected.prepared.checkpointBudget;
    if (selected.endBoundaryIndex < boundaries.length - 1 &&
        retained.some((row, i) => row.digest !== generated.sourceDigests[i]!.digest)) {
      const prefix = Object.freeze(generated.sourceDigests.slice(0, retained.length));
      params = params.previous
        ? { ...params, previous: { ...params.previous, sourceDigests: prefix } }
        : { ...params, inheritedSourceDigests: prefix };
    }
    state = Object.freeze({
      continuation: generated.continuation,
      sourceDigests: generated.sourceDigests,
      coveredThroughByte: selected.slice.range.endByteExclusive,
    });
    params.onProgress?.({ step: "processing", completedBytes: selected.slice.range.endByteExclusive, totalBytes: selected.slice.range.totalBytes });
    startBoundaryIndex = selected.endBoundaryIndex;
    outputIncompleteRetryEndBoundaryIndex = undefined;
  }
  const totalBytes = boundaries.at(-1)!.byteOffset;
  if (!state || state.coveredThroughByte !== totalBytes) {
    throw new Error("context_compaction_source_slice_coverage_incomplete");
  }
  const candidate = Object.freeze({
    kind: "runtime_semantic_compaction_checkpoint_v2" as const,
    scopeId: params.scopeId,
    ...params.binding,
    sourceRevision: params.sourceRevision,
    sourceDigests: state.sourceDigests,
    continuation: state.continuation,
  });
  assertValidSemanticCompactionCheckpoint(candidate);
  return candidate;
}

async function prepareSemanticCompactionSliceInputForAdmission(
  params: SemanticCompactionGenerationParams,
  slice: SemanticCompactionSourceSlice,
  state: SemanticCompactionFoldState | undefined,
) {
  const completeSource = slice.range.endByteExclusive === slice.range.totalBytes;
  const checkpointBudget = prepareReplacementCompactionBudget(params, params.sources, completeSource);
  const { outputSources, retained, checkpointTokenAllowance } = checkpointBudget;
  const format = createSemanticCompactionFormat(
    outputSources,
    checkpointTokenAllowance,
    params.projectionRepair ? "omit" : undefined,
    retained.length,
    params.binding.allowedConsumers,
  );
  const messages = retained.length
    ? buildSemanticCompactionSliceUpdateMessages(params, slice, state, retained.length)
    : buildSemanticCompactionSliceMessages(params, slice, state);
  const admission = await assessSemanticCompactionMessagesForAdmission(
    params.request,
    messages,
    format,
    params.boundSteeringVersion,
    params.projectionRepair ? "omit" : undefined,
  );
  const repairHeadroom = assessSemanticCompactionRepairHeadroom({
    assessment: admission.assessment,
    validation: SEMANTIC_COMPACTION_SLICE_VALIDATION,
    consumerCapacityCheck: !!checkpointBudget.checkConsumerCapacity,
    ...(admission.tokenEstimation !== undefined
      ? { tokenEstimation: admission.tokenEstimation }
      : {}),
  });
  return Object.freeze({
    messages, format, checkpointBudget,
    repairHeadroom,
  });
}
