import type { CompactionProgressObserver } from "./context-compaction-progress.js";
import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import type { RequestMessagesBudgetAssessment } from "../context/request-context-budget.js";

export type ModelStepCompactionScope = "session_history" | "active_request";

/** Feedback from the consumer envelope, local to one additional compaction cycle. */
export type ContextCompactionProjectionRepair = Readonly<{
  reason: "projection_not_reduced" | "envelope_exceeds_available_input" | "provider_context_overflow" | "provider_output_incomplete";
  originalInputTokens: number;
  candidateInputTokens: number;
  targetInputTokens: number;
}>;

export type ModelStepCompactionPreparationContext = Readonly<{
  /** Check the actual consuming input before asking for a smaller checkpoint. */
  assessConsumerInput?(messages: readonly ChatMessage[], signal: AbortSignal): Promise<RequestMessagesBudgetAssessment>;
  boundSteeringVersion?: number;
  onProgress?: CompactionProgressObserver;
  /** Assess one retained candidate through the current consumer's full input. */
  canRetainProjection?(messages: readonly ChatMessage[]): Promise<boolean>;
  /** Count the consumer envelope after replacing the covered sources and removing its checkpoint. */
  measureCheckpointBudget?(messagesWithoutCheckpoint: readonly ChatMessage[]): Promise<Readonly<{
    fixedInputTokens: number;
    availableInputTokens: number;
    targetInputTokens: number;
  }>>;
  projectionRepair?: ContextCompactionProjectionRepair;
  /** One rejected provider call may replace covered summaries from original sources. */
  recompactFromSources?: true;
  /** Recovery shares the rejected model attempt's deadline. */
  abortSignal?: AbortSignal;
}>;

/** Provisional checkpoint. Active-request owners commit synchronously. */
export type ModelStepContextCompactionPreparation = Readonly<{
  messages: readonly ChatMessage[];
  /** The compactor already spent the consumer's one budget correction on this candidate. */
  usedCapacityRepair?: true;
  scopeId: string;
  sourceRevision: number | string;
  coveredSourceCount: number;
  /** Trusted exhaustion proof for this stage's scope in the uncommitted candidate. */
  hasExhaustedCompactionSources?: boolean;
  commit(): void | Promise<void>;
}>;

export type ModelStepCompactionStageOutcome =
  | Readonly<{
      kind: "prepared";
      preparation: ModelStepContextCompactionPreparation;
    }>
  | Readonly<{
      kind: "unavailable";
      reason: "no_eligible_sources" | "no_new_sources";
    }>;

export type ModelStepCompactionStage = Readonly<{
  compactionScope: ModelStepCompactionScope;
  scopeId: string;
  /** The owning compactor supports a minimal-instruction projection repair. */
  supportsProjectionRepair?: true;
  /** Ask admission to measure room for the checkpoint while reserving input for the next decision. */
  nextStepReserveTokens?: number;
  prepare(
    messages: readonly ChatMessage[],
    context?: ModelStepCompactionPreparationContext,
  ): Promise<ModelStepCompactionStageOutcome>;
}>;

/** Ordered complete rows that an owner can omit only after counting its full provider view. */
export type OptionalProviderContextProjection = Readonly<{
  rowCount: number;
  render(retainedRows: number): readonly ChatMessage[];
  /** A provider may decline to count a large optional view. The original input must still be counted. */
  optionalCountFallback?: true;
  /** A final optional offer can still fit alongside a smaller set of complete rows. */
  offerOnSubset?(retained: readonly ChatMessage[]): readonly ChatMessage[];
  /** Passive text measured last, without displacing any admitted rows or references. */
  supplement?: Readonly<{
    after: ChatMessage;
    /** A fraction of 1 offers the full addition. Only the owner may shorten it. */
    render(admitted: readonly ChatMessage[], fraction: number): readonly ChatMessage[];
    nextStepReserveTokens: number;
  }>;
}>;

export type ModelStepContextCompactionController = Readonly<{
  /** An active checkpoint can change the choices available in this very invocation. */
  checkpointVariant?: Readonly<{
    matches(messages: readonly ChatMessage[]): boolean;
    format(withReference: boolean, messages?: readonly ChatMessage[]): ModelGatewayJsonSchemaFormat;
    onDelivery(included: boolean, messages: readonly ChatMessage[]): void;
    wasDelivered(): boolean;
  }>;
  /** Count a whole passive reference only in the consuming view. Never compact it into history. */
  optionalReference?: Readonly<{
    /** Never even count private reference text against a different provider profile. */
    requiredProfileId?: string;
    after: ChatMessage;
    message: ChatMessage;
    nextStepReserveTokens: number;
    /** Shrink matching history only in the candidate that contains this reference. */
    projectHistory?(messages: ChatMessage[]): ChatMessage[];
    /** Additional instructions and output choices travel only with this exact reference. */
    variant?: Readonly<{
      format: ModelGatewayJsonSchemaFormat;
      project(messages: ChatMessage[]): ChatMessage[];
      wasDelivered(): boolean;
    }>;
    onDelivery?(included: boolean, messages: readonly ChatMessage[]): void;
  }>;
  /** Projects committed state once, before the complete envelope is assessed. */
  project(messages: readonly ChatMessage[]): ChatMessage[];
  /** Renders the admitted provider view for counting and delivery. Source scans use the original messages. */
  projectProviderMessages?(messages: readonly ChatMessage[]): readonly ChatMessage[];
  projectOptionalProviderContext?(messages: readonly ChatMessage[]): OptionalProviderContextProjection | undefined;
  /**
   * Offers a smaller presentation of owned optional context after measured overflow.
   * A still-oversized reduction may be passed back to the same owner.
   * No model calls or persistent effects; mandatory messages remain unchanged.
   * Return the same array when unchanged to avoid another budget measurement.
   */
  projectForCompaction?(
    messages: readonly ChatMessage[],
  ): readonly ChatMessage[];
  /** Trusted projection proof plus a fresh source scan; never model-authored JSON. */
  hasExhaustedVerifiedCompactionSources?(
    messages: readonly ChatMessage[],
  ): boolean;
  /** Ordered, invocation-local plan; never scans sources or calls the model. */
  getStages(): readonly ModelStepCompactionStage[];
}>;
