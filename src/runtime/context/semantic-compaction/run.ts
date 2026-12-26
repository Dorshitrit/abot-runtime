import {
  assessSemanticCompactionMessages,
  assessSemanticCompactionMessagesForAdmission,
} from "./generation-admission.js";
import type {
  SemanticCompactionGenerationParams,
} from "./generation-contracts.js";
import {
  assertInheritedCompactionSourceDigests,
  projectCompactionBatchParams,
  resolvePriorCompactionSourceDigests,
} from "./inherited-source-digests.js";
import { registerSemanticCompactionSources } from "./generation-source-registration.js";
import { generateSemanticCompactionSlicedSource } from "./sliced-source.js";
import { invokeSemanticCompactionFold } from "./candidate-invocation.js";
import {
  resolveRequestBudgetInputTokens,
} from "../request-context-budget.js";
import { traceDebug } from "../../observability/debug-logger.js";
import {
  resolveOutputIncompleteBatchRetry,
  traceOutputIncompleteBatchRetry,
  type OutputIncompleteBatchRetry,
} from "./output-incomplete-retry.js";
import {
  CONTEXT_COMPACTION_MODEL_STEP,
  assertValidSemanticCompactionCheckpoint,
  assertValidSemanticCompactionCheckpointBinding,
  createSemanticCompactionSha256Fingerprint,
  sameSemanticCompactionCheckpointBinding,
  semanticCompactionDigestTotalLength,
  type SemanticCompactionCandidate,
} from "./contracts.js";
import {
  createSemanticCompactionFormat,
  SEMANTIC_COMPACTION_BATCH_SOURCE_MAX_COUNT,
} from "./format.js";
import { prepareReplacementCompactionBudget } from "./replacement-budget.js";
import { withConsumerCheckpointTarget } from "./consumer-checkpoint-budget.js";
import { buildSemanticCompactionMessages } from "./generation-input.js";
import {
  SEMANTIC_COMPACTION_BATCH_VALIDATION,
  assessSemanticCompactionRepairHeadroom,
} from "./repair-headroom.js";

export type {
  SemanticCompactionGenerationParams,
  SemanticCompactionRequest,
} from "./generation-contracts.js";

export function assessSemanticCompactionInput(
  params: SemanticCompactionGenerationParams,
) {
  return prepareSemanticCompactionInput(params).assessment;
}

async function assessSemanticCompactionInputForAdmission(
  params: SemanticCompactionGenerationParams,
) {
  return (await prepareSemanticCompactionInputForAdmission(params))
    .repairHeadroom;
}

export async function generateSemanticCompactionCandidate(
  params: SemanticCompactionGenerationParams,
): Promise<SemanticCompactionCandidate> {
  const prepared = await prepareSemanticCompactionInputForAdmission(params);
  if (!prepared.repairHeadroom.fits) {
    traceDebug("runtime.context.compaction", "model.input_rejected", {
      requestId: params.request.requestId,
      modelStep: CONTEXT_COMPACTION_MODEL_STEP,
      scopeId: params.scopeId,
      sourceRevision: params.sourceRevision,
      newSourceCount: params.sources.length,
      estimatedInputTokens: prepared.assessment.budget.estimatedInputTokens,
      inputTokens: resolveRequestBudgetInputTokens(prepared.assessment.budget),
      availableInputTokens: prepared.assessment.budget.availableInputTokens,
      repairReserveTokens: prepared.repairHeadroom.repairReserveTokens,
      issueCode: "context_compaction_input_exceeds_budget",
    });
    throw new Error("context_compaction_input_exceeds_budget");
  }
  registerSemanticCompactionSources(params);
  const startedAt = Date.now();
  traceDebug("runtime.context.compaction", "model.started", {
    requestId: params.request.requestId,
    modelStep: CONTEXT_COMPACTION_MODEL_STEP,
    scopeId: params.scopeId,
    sourceRevision: params.sourceRevision,
    previousCoveredSourceCount: resolvePriorCompactionSourceDigests(params).length,
    newSourceCount: params.sources.length,
    inputCharacterCount: prepared.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    ),
  });

  try {
    const generated = await invokeSemanticCompactionFold(params, prepared, SEMANTIC_COMPACTION_BATCH_VALIDATION);
    const candidate = Object.freeze({
      kind: "runtime_semantic_compaction_checkpoint_v2" as const,
      scopeId: params.scopeId,
      ...params.binding,
      sourceRevision: params.sourceRevision,
      sourceDigests: generated.sourceDigests,
      continuation: generated.continuation,
    });
    assertValidSemanticCompactionCheckpoint(candidate);
    traceDebug("runtime.context.compaction", "model.completed", {
      requestId: params.request.requestId,
      modelStep: CONTEXT_COMPACTION_MODEL_STEP,
      scopeId: params.scopeId,
      sourceRevision: params.sourceRevision,
      coveredSourceCount: candidate.sourceDigests.length,
      replacementCheckpoint: true,
      digestMode: prepared.checkpointBudget.retained.length ? "new_sources" : "rolling_replacement",
      previousDigestCharacters: semanticCompactionDigestTotalLength(
        resolvePriorCompactionSourceDigests(params),
      ),
      replacementDigestCharacters: semanticCompactionDigestTotalLength(
        candidate.sourceDigests,
      ),
      durationMs: Date.now() - startedAt,
    });
    return candidate;
  } catch (error: unknown) {
    traceDebug("runtime.context.compaction", "model.failed", {
      requestId: params.request.requestId,
      modelStep: CONTEXT_COMPACTION_MODEL_STEP,
      scopeId: params.scopeId,
      sourceRevision: params.sourceRevision,
      errorType: error instanceof Error ? error.name : typeof error,
      durationMs: Date.now() - startedAt,
    });
    throw error;
  }
}

/**
 * Folds canonical sources in deterministic order. A source that cannot fit as
 * one compactor input is folded across contiguous UTF-8 ranges, while the
 * returned checkpoint still contains exactly one digest for the full source.
 */
export async function generateSemanticCompactionCandidateBatched(
  params: SemanticCompactionGenerationParams,
): Promise<SemanticCompactionCandidate> {
  assertInheritedCompactionSourceDigests(params);
  registerSemanticCompactionSources(params);
  if (params.measureCheckpointTarget) params = await withConsumerCheckpointTarget(params, params.measureCheckpointTarget);
  return generateRegisteredCompactionBatches(params);
}

async function generateRegisteredCompactionBatches(
  params: SemanticCompactionGenerationParams,
): Promise<SemanticCompactionCandidate> {
  let candidate = params.previous;
  let nextSourceIndex = 0;
  // After a cut output the same position is tried again with fewer sources.
  let cutRetry: OutputIncompleteBatchRetry | undefined;
  while (nextSourceIndex < params.sources.length) {
    params.onProgress?.({ step: "processing", unit: "sources", completedUnits: nextSourceIndex, totalUnits: params.sources.length });
    let selectedParams: SemanticCompactionGenerationParams | undefined;
    for (
      let endSourceIndex = Math.min(
        params.sources.length,
        nextSourceIndex + (cutRetry?.sourceLimit ?? SEMANTIC_COMPACTION_BATCH_SOURCE_MAX_COUNT),
      );
      endSourceIndex > nextSourceIndex;
      endSourceIndex -= 1
    ) {
      const batch = Object.freeze(
        params.sources.slice(nextSourceIndex, endSourceIndex),
      );
      const batchParams = projectCompactionBatchParams(params, candidate, batch, endSourceIndex === params.sources.length);
      if ((await assessSemanticCompactionInputForAdmission(batchParams)).fits) {
        selectedParams = batchParams;
        break;
      }
    }
    if (selectedParams) {
      try {
        candidate = await generateSemanticCompactionCandidate(selectedParams);
      } catch (error: unknown) {
        cutRetry = resolveOutputIncompleteBatchRetry(error, selectedParams.sources.length);
        if (!cutRetry) throw error;
        traceOutputIncompleteBatchRetry(params, selectedParams.sources.length, cutRetry);
        continue;
      }
      nextSourceIndex += selectedParams.sources.length;
      cutRetry = undefined;
      params.onProgress?.({ step: "processing", unit: "sources", completedUnits: nextSourceIndex, totalUnits: params.sources.length });
      continue;
    }
    const source = params.sources[nextSourceIndex]!;
    const slicedParams = projectCompactionBatchParams(
      params, candidate, Object.freeze([source]), nextSourceIndex + 1 === params.sources.length,
    );
    candidate = await generateSemanticCompactionSlicedSource(
      { ...slicedParams, onProgress: (progress) => params.onProgress?.({
        ...progress, unit: "sources", completedUnits: nextSourceIndex, totalUnits: params.sources.length,
      }) },
      source,
      cutRetry?.cutWholeSource,
    );
    nextSourceIndex += 1;
    cutRetry = undefined;
    params.onProgress?.({ step: "processing", unit: "sources", completedUnits: nextSourceIndex, totalUnits: params.sources.length });
  }
  if (!candidate) {
    throw new Error("context_compaction_sources_empty");
  }
  return candidate;
}

function prepareSemanticCompactionInput(
  params: SemanticCompactionGenerationParams,
) {
  assertValidSemanticCompactionCheckpointBinding(params.binding);
  if (
    params.binding.requestId !== params.request.requestId ||
    createSemanticCompactionSha256Fingerprint(params.request.prompt) !==
      params.binding.currentRequestFingerprint ||
    createSemanticCompactionSha256Fingerprint(params.preservationObjective) !==
      params.binding.objectiveFingerprint ||
    !params.scopeId.trim() ||
    !Number.isSafeInteger(params.sourceRevision) ||
    params.sourceRevision < 0 ||
    params.sources.length === 0
  ) {
    throw new Error("context_compaction_input_binding_invalid");
  }
  const sourceRefs = params.sources.map(({ sourceRef }) => sourceRef);
  if (
    new Set(sourceRefs).size !== sourceRefs.length ||
    params.sources.some(
      (source) =>
        source.content.length === 0 ||
        createSemanticCompactionSha256Fingerprint(source.content) !==
          source.sourceFingerprint,
    )
  ) {
    throw new Error("context_compaction_source_refs_invalid");
  }
  if (params.previous) {
    assertValidSemanticCompactionCheckpoint(params.previous);
    if (
      params.previous.scopeId !== params.scopeId ||
      !sameSemanticCompactionCheckpointBinding(
        params.previous,
        params.binding,
      ) ||
      params.previous.sourceRevision > params.sourceRevision ||
      params.previous.sourceDigests.some(({ sourceRef }) =>
        sourceRefs.includes(sourceRef),
      )
    ) {
      throw new Error("context_compaction_checkpoint_not_applicable");
    }
  }
  const checkpointBudget = prepareReplacementCompactionBudget(params);
  const { outputSources, retained, checkpointTokenAllowance } = checkpointBudget;
  const messages = buildSemanticCompactionMessages(params);
  const format = createSemanticCompactionFormat(
    outputSources,
    checkpointTokenAllowance,
    params.projectionRepair ? "omit" : undefined,
    retained.length,
    params.binding.allowedConsumers,
  );
  const assessment = assessSemanticCompactionMessages(
    params.request,
    messages,
    format,
    params.projectionRepair ? "omit" : undefined,
  );
  return Object.freeze({
    messages,
    format,
    checkpointBudget,
    assessment,
  });
}

async function prepareSemanticCompactionInputForAdmission(
  params: SemanticCompactionGenerationParams,
) {
  const prepared = prepareSemanticCompactionInput(params);
  const admission = await assessSemanticCompactionMessagesForAdmission(
    params.request,
    prepared.messages,
    prepared.format,
    params.boundSteeringVersion,
    params.projectionRepair ? "omit" : undefined,
  );
  const repairHeadroom = assessSemanticCompactionRepairHeadroom({
    assessment: admission.assessment,
    validation: SEMANTIC_COMPACTION_BATCH_VALIDATION,
    consumerCapacityCheck: !!prepared.checkpointBudget.checkConsumerCapacity,
    ...(admission.tokenEstimation !== undefined
      ? { tokenEstimation: admission.tokenEstimation }
      : {}),
  });
  return Object.freeze({
    ...prepared,
    assessment: admission.assessment,
    repairHeadroom,
  });
}
