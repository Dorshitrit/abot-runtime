import { ModelOutputIncompleteError } from "../../model/provider-completion.js";
import { traceDebug } from "../../observability/debug-logger.js";
import { CONTEXT_COMPACTION_MODEL_STEP } from "./contracts.js";
import type { SemanticCompactionGenerationParams } from "./generation-contracts.js";

/**
 * A cut output means one call was asked for too much at once. Only that
 * failure is retried, and only with a smaller unit of the same sources, so
 * every retry leaves the call more room than the one before it.
 */
export type OutputIncompleteBatchRetry = Readonly<{
  /** Zero sends the single remaining source to the sliced fold. */
  sourceLimit: number;
  cutWholeSource?: ModelOutputIncompleteError;
}>;

/** After a cut batch: half the sources; a single source continues as slices. */
export function resolveOutputIncompleteBatchRetry(
  error: unknown,
  selectedSourceCount: number,
): OutputIncompleteBatchRetry | undefined {
  if (!(error instanceof ModelOutputIncompleteError)) return undefined;
  if (selectedSourceCount > 1) {
    return Object.freeze({ sourceLimit: Math.floor(selectedSourceCount / 2) });
  }
  return Object.freeze({ sourceLimit: 0, cutWholeSource: error });
}

/** After a cut slice: half its boundaries, once; a single boundary cannot shrink. */
export function resolveOutputIncompleteRetryEndBoundary(params: {
  error: unknown;
  startBoundaryIndex: number;
  selectedEndBoundaryIndex: number;
  retryAlreadySelected: boolean;
}): number | undefined {
  if (
    !(params.error instanceof ModelOutputIncompleteError) ||
    params.retryAlreadySelected
  ) {
    return undefined;
  }
  const selectedBoundaryCount =
    params.selectedEndBoundaryIndex - params.startBoundaryIndex;
  return selectedBoundaryCount > 1
    ? params.startBoundaryIndex + Math.floor(selectedBoundaryCount / 2)
    : undefined;
}

/**
 * A source whose whole-source call was cut starts its fold at half the source.
 * One that cannot be halved keeps the original failure.
 */
export function resolveCutSourceRetryEndBoundary(
  cutWholeSource: ModelOutputIncompleteError | undefined,
  boundaryCount: number,
): number | undefined {
  if (!cutWholeSource) return undefined;
  const retryEndBoundaryIndex = resolveOutputIncompleteRetryEndBoundary({
    error: cutWholeSource,
    startBoundaryIndex: 0,
    selectedEndBoundaryIndex: boundaryCount - 1,
    retryAlreadySelected: false,
  });
  if (retryEndBoundaryIndex === undefined) throw cutWholeSource;
  return retryEndBoundaryIndex;
}

export function traceOutputIncompleteBatchRetry(
  params: SemanticCompactionGenerationParams,
  previousSourceCount: number,
  retry: OutputIncompleteBatchRetry,
): void {
  traceDebug("runtime.context.compaction", "source_batch.repartitioned", {
    requestId: params.request.requestId,
    modelStep: CONTEXT_COMPACTION_MODEL_STEP,
    scopeId: params.scopeId,
    reason: "output_incomplete",
    previousSourceCount,
    retrySourceLimit: retry.sourceLimit,
  });
}
