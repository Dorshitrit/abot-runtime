import type { RequestSteeringSnapshot } from "../request/request-steering.js";
import type { ChatMessage, ModelStructuredOutputRepair } from "../../model-gateway/types.js";
import type { ModelStep } from "../../shared/model-steps.js";
import type { ConfiguredStepInstructionPolicy } from "../config/runner/step-instructions.js";
import type { ModelStepContextCompactionController } from "./context-compaction-contracts.js";
import type { StreamRepetitionPolicy } from "./stream-array-repetition.js";

export type {
  ModelStepCompactionScope,
  ModelStepCompactionStage,
  ModelStepCompactionStageOutcome,
  ModelStepContextCompactionController,
  ModelStepContextCompactionPreparation,
} from "./context-compaction-contracts.js";

export type ModelStepOutputDiagnostics = Readonly<{
  outputLength: number;
  /** Runtime-owned steering snapshot used by this provider attempt. */
  steeringVersion?: number;
  transportOutputLength?: number;
  terminalEventCount?: number;
  providerCompletionReason?: string | null;
  providerInputTokens?: number;
  providerOutputTokens?: number;
  providerTotalTokens?: number;
}>;

/** Removes only caller-owned optional context; mandatory messages stay exact. */
export type ModelStepOptionalContextProjection = (
  messages: readonly ChatMessage[],
) => readonly ChatMessage[];

export type ModelStepInvocationInput<T> = Readonly<{
  modelStep: ModelStep;
  messages: ChatMessage[];
  /** Invocation-local exact reference; never serialized with message or session state. */
  promptCacheBoundaryBeforeMessage?: ChatMessage;
  /** Captured once per logical attempt, measured and sent last; never given to compaction or persisted. */
  createInvocationTailMessages?: () => readonly ChatMessage[];
  timeoutReason: string;
  /** Optional tighter parent deadline for nested work, without replacing request cancellation. */
  abortSignal?: AbortSignal;
  /** A frozen caller decision; supersession returns control instead of retrying this step. */
  boundSteeringVersion?: number;
  /** Exact user updates returned to a Planner by its own yielded Worker. */
  callerSteering?: RequestSteeringSnapshot;
  format?: "json" | Record<string, unknown>;
  /** Local stream observer only. Never part of the model request or conversation. */
  streamRepetition?: StreamRepetitionPolicy;
  /** Attempt-local format repair; never persisted or projected into messages. */
  structuredOutputRepair?: ModelStructuredOutputRepair;
  /** One output-capacity recovery claim across every schema or steering attempt of this decision. */
  takeOutputHeadroomRetry?(): boolean;
  /** Claims the single local deadline rescue shared by this controls preparation's schema attempts. */
  takeTimeoutRetry?(): boolean;
  /** Exact input bypasses compaction, but must fit the shared input budget. */
  contextRetention?: "exact";
  /** Isolated internal phases may omit the semantic step's configured guidance. */
  configuredInstructionPolicy?: ConfiguredStepInstructionPolicy;
  /** Pure optional omission after full-envelope assessment; never compacts or persists. */
  optionalContextProjection?: ModelStepOptionalContextProjection;
  contextCompaction?: ModelStepContextCompactionController;
  /** Async validators must forward this attempt signal to their own work. */
  accept(
    text: string,
    diagnostics: ModelStepOutputDiagnostics,
    abortSignal: AbortSignal,
  ): T | Promise<T>;
}>;

/** Request-owned port shared by every model step in one accepted request. */
export type RequestModelStepPort = Readonly<{
  invoke<T>(params: ModelStepInvocationInput<T>): Promise<T>;
}>;
