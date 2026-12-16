import type { CompactionProgressObserver } from "../../model/context-compaction-progress.js";
import type { ModelStep } from "../../../shared/model-steps.js";
import type { RequestMessagesBudgetAssessment } from "../request-context-budget.js";
import type {
  SemanticCompactionCandidate,
  SemanticCompactionCheckpoint,
  SemanticCompactionCheckpointBinding,
  SemanticCompactionDigest,
  SemanticCompactionSource,
} from "./contracts.js";
import type {
  BoundRequestModelInvocationContext,
  RequestExecutionSeed,
} from "../../request/contracts.js";
import type { SuperCompactionFailureOwner } from "../super-compaction-failure-owner.js";
import type { ContextCompactionProjectionRepair } from "../../model/context-compaction-contracts.js";

export type CheckpointEnvelopeMeasurement = Readonly<{
  consumer: ModelStep;
  assessment: RequestMessagesBudgetAssessment;
  issue?: string;
  measure(candidate: SemanticCompactionCheckpoint, signal: AbortSignal): Promise<RequestMessagesBudgetAssessment>;
}>;

export type SemanticCompactionGenerationParams = Readonly<{
  request: SemanticCompactionRequest;
  scopeId: string;
  binding: SemanticCompactionCheckpointBinding;
  sourceRevision: number;
  preservationObjective: string;
  /** Invocation-local freshness binding; never part of a saved checkpoint. */
  boundSteeringVersion?: number;
  projectionRepair?: ContextCompactionProjectionRepair;
  /** Transient generation target for the final source inventory; the complete envelope decides admission. */
  checkpointTarget?: Readonly<{ sourceCount: number; tokens: number }>;
  measureCheckpointTarget?(probe: SemanticCompactionCheckpoint): Promise<number | undefined>;
  checkCheckpointCapacity?(
    candidate: SemanticCompactionCheckpoint,
    size: Readonly<{ inputTokens: number; targetTokens: number; estimated: boolean }>,
    signal: AbortSignal,
  ): Promise<string | CheckpointEnvelopeMeasurement | undefined>;
  onProgress?: CompactionProgressObserver;
  previous?: SemanticCompactionCheckpoint;
  /** Rebuilding an existing checkpoint from originals must cover the entire source inventory. */
  requiresFullCoverage?: true;
  /** Input only. Already recorded results following the current item in the FIFO queue. */
  laterRecordedResultCount?: number;
  /** Invocation-local consumer admission for retained SUPER digests. */
  canRetainCandidate?(candidate: SemanticCompactionCandidate): Promise<boolean>;
  /** Measure the bound invocation, including checkpoint carriers and retained evidence. */
  assessCheckpointProjection?(candidate: SemanticCompactionCheckpoint): Promise<RequestMessagesBudgetAssessment>;
  /** Verified EA predecessor evidence only; exclusive with previous and never persisted. */
  inheritedSourceDigests?: readonly SemanticCompactionDigest[];
  /** Model step that will consume the checkpoint. */
  consumer?: ModelStep;
  sources: readonly SemanticCompactionSource[];
  /** The source owner may narrow what the compactor reads; the stored identity stays unchanged. */
  projectSourceInput?(source: SemanticCompactionSource): SemanticCompactionSource;
  registrationMode?: "atomic";
  failureOwner?: SuperCompactionFailureOwner;
}>;

export type SemanticCompactionRequest = BoundRequestModelInvocationContext &
  Pick<RequestExecutionSeed, "prompt" | "contextCompactionStore">;
