import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ModelStepCompactionPreparationContext } from "../../model/context-compaction-contracts.js";
import { estimateMessageTokens } from "../token-estimator.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionDigest } from "./contracts.js";
import type { SemanticCompactionGenerationParams } from "./generation-contracts.js";
import { resolvePriorCompactionSourceDigests } from "./inherited-source-digests.js";
import { resolveRequestBudgetInputTokens } from "../request-context-budget.js";
import { buildSemanticCompactionTokenBudgetIssue } from "./repair-headroom.js";

/** Count the assembled consumer and retain that same projection for any measured checkpoint repair. */
export function createCheckpointCapacityCheck(
  consumer: SemanticCompactionGenerationParams["consumer"],
  assess: ModelStepCompactionPreparationContext["assessConsumerInput"],
  project: (candidate: SemanticCompactionCheckpoint) => readonly ChatMessage[],
) {
  if (!assess || !consumer) return undefined;
  let requestedRepair = false;
  const measure = (candidate: SemanticCompactionCheckpoint, signal: AbortSignal) => assess(project(candidate), signal);
  const check: NonNullable<SemanticCompactionGenerationParams["checkCheckpointCapacity"]> = async (candidate, size, signal) => {
    signal.throwIfAborted();
    const assessment = await measure(candidate, signal);
    signal.throwIfAborted();
    if (assessment.fits) return { consumer, assessment, measure };
    requestedRepair = true;
    const issue = buildSemanticCompactionTokenBudgetIssue(size.inputTokens, size.targetTokens, {
      inputTokens: resolveRequestBudgetInputTokens(assessment.budget),
      availableInputTokens: assessment.budget.availableInputTokens,
      estimated: size.estimated || assessment.budget.measuredInputTokens === undefined,
    });
    return { consumer, assessment, measure, issue };
  };
  return { check, get repaired() { return requestedRepair; } };
}

type CheckpointProjection = (
  checkpoint: SemanticCompactionCheckpoint,
  recordStandaloneCheckpoint: (message: ChatMessage) => void,
) => readonly ChatMessage[];

/** Use the exact consumer envelope. Its instructions, schema and retained receipts are fixed costs. */
export function createConsumerCheckpointBudgetMeasurement(
  measure: ModelStepCompactionPreparationContext["measureCheckpointBudget"],
  project: CheckpointProjection,
  projectFixedEvidence?: (messages: readonly ChatMessage[]) => readonly ChatMessage[],
): SemanticCompactionGenerationParams["measureCheckpointTarget"] {
  if (!measure) return undefined;
  return async (probe) => {
    let ownCheckpoint: ChatMessage | undefined;
    const projected = project(probe, (message) => { ownCheckpoint = message; });
    // Embedded checkpoints cannot be removed without also dropping a receipt.
    if (!ownCheckpoint || !projected.includes(ownCheckpoint)) return undefined;
    const fixed = (projectFixedEvidence?.(projected) ?? projected).filter(message => message !== ownCheckpoint);
    const budget = await measure(fixed);
    const targetRoom = budget.targetInputTokens - budget.fixedInputTokens;
    const hardRoom = budget.availableInputTokens - budget.fixedInputTokens;
    const referenceOverhead = estimateMessageTokens(ownCheckpoint);
    // Even an empty checkpoint cannot fit. Aim for a minimal account; final admission owns the result.
    if (hardRoom <= 0) return referenceOverhead;
    if (targetRoom <= 0) return hardRoom;
    return Math.min(hardRoom, Math.max(targetRoom, referenceOverhead));
  };
}

/** Runs after exact source registration. The placeholder only exercises the owner's projection. */
export async function withConsumerCheckpointTarget(
  params: SemanticCompactionGenerationParams,
  measure: NonNullable<SemanticCompactionGenerationParams["measureCheckpointTarget"]>,
): Promise<SemanticCompactionGenerationParams> {
  const probe = createCheckpointBudgetProbe(params);
  const tokens = await measure(probe);
  if (tokens === undefined) return params;
  return { ...params, checkpointTarget: { sourceCount: probe.sourceDigests.length, tokens } };
}

/**
 * The smallest checkpoint a compaction can end with. A replacement keeps what the previous
 * checkpoint already holds, so the floor carries its digests and continuation at their real size.
 */
export function createCheckpointFloorProbe(
  params: Parameters<typeof createCheckpointBudgetProbe>[0],
): SemanticCompactionCheckpoint {
  const probe = createCheckpointBudgetProbe(params);
  const priorDigests = resolvePriorCompactionSourceDigests(params);
  return {
    ...probe,
    sourceDigests: [...priorDigests, ...probe.sourceDigests.slice(priorDigests.length)],
    continuation: params.previous?.continuation ?? probe.continuation,
  };
}

/** The smallest checkpoint over the final source inventory; it carries no account of the sources. */
export function createCheckpointBudgetProbe(
  params: Pick<
    SemanticCompactionGenerationParams,
    "binding" | "scopeId" | "sourceRevision" | "sources" | "previous" | "inheritedSourceDigests"
  >,
): SemanticCompactionCheckpoint {
  const sources = [...resolvePriorCompactionSourceDigests(params), ...params.sources];
  const sourceDigests: SemanticCompactionDigest[] = sources.map(({ sourceRef, sourceFingerprint }) => ({
    sourceRef, sourceFingerprint, digest: ".",
  }));
  return {
    kind: "runtime_semantic_compaction_checkpoint_v2", ...params.binding,
    scopeId: params.scopeId, sourceRevision: params.sourceRevision, sourceDigests,
    continuation: {
      completed: [], currentState: ".", findings: [], evidenceRefs: [], artifacts: [],
      decisions: [], failedApproaches: [], openWork: [], blockers: [], nextStep: ".",
    },
  };
}
