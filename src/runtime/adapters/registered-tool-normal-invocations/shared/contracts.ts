import type { CapabilityResultReference, OperationInputResultReference } from "../../../orchestration/capability-adapters/result.js";
import type { BoundApprovalDecision } from "../../../orchestration/worker-capabilities/approval-contracts.js";
import type { ToolEventExecutorIdentity } from "./event-metadata.js";
import type { RequestToolResources } from "../../../capabilities/request-tool-resources.js";
import type {
  RegisteredToolNormalInvocation,
  ToolActionSummary,
  ToolExecutionResult,
  ToolExecutionSharedState,
  ToolNormalInvocationEffect,
  ToolNormalInvocationOperation,
} from "../../../../capabilities/tool-types.js";
import type {
  ToolApprovalController,
  ToolApprovalRequest,
  ToolPermissionMode,
  ToolRegistry,
} from "../../../ports.js";
import type {
  RegisteredToolPayloadContextPlan,
  RegisteredToolStagedPayloadPlan,
} from "../../registered-tool-payload-plan.js";

/**
 * Opaque request-scoped authority for one config-filtered ordinary operation.
 * The handle is bound through a WeakMap and cannot be reconstructed by model
 * output, profile data or a structurally similar object.
 */
export type RegisteredToolNormalInvocationHandle = Readonly<{
  kind: "registered_tool_normal_invocation_handle";
}>;

export type RegisteredToolNormalInvocationProjection = Readonly<{
  preparePayload?: (controls: Readonly<Record<string, unknown>>) =>
    Promise<import("../../../../capabilities/tool-payload-preparation.js").ToolPreparedPayload>;
  handle: RegisteredToolNormalInvocationHandle;
  operation: ToolNormalInvocationOperation;
  runtimePathBindings?: readonly Readonly<{
    param: string;
    default?: ".";
  }>[];
  payloadContextPlan?: RegisteredToolPayloadContextPlan;
  stagedPayloadPlan?: RegisteredToolStagedPayloadPlan;
}>;

export type RegisteredToolNormalInvocationRejection = Readonly<{
  status: "rejected";
  code: string;
  message: string;
}>;

export type RegisteredToolNormalInvocationExecution = Readonly<{
  status: "executed";
  effect: ToolNormalInvocationEffect;
  result: ToolExecutionResult;
  completionActions: readonly ToolActionSummary[];
  operationInputReferences?: readonly OperationInputResultReference[];
}>;

export type RegisteredToolNormalInvocationResult =
  | RegisteredToolNormalInvocationExecution
  | RegisteredToolNormalInvocationRejection;

export type RegisteredToolPreparedNormalInvocation = Readonly<{
  status: "prepared";
  snapshot: unknown;
  approvalRequest?: ToolApprovalRequest;
  applyApprovalDecision(decision: BoundApprovalDecision): void;
  /** Opaque identity of the exact normalized call that would be executed. */
  actionFingerprint: string;
  /** Exact validated non-payload controls accepted for this invocation. */
  acceptedControls: Readonly<Record<string, unknown>>;
  /** Client-only terminal event when admission is rejected before execution. */
  emitRejection(
    input: Readonly<{
      executionId: string;
      executorIdentity: ToolEventExecutorIdentity;
      errorCode: string;
    }>,
  ): void;
  /** Canonical execution identity for client lifecycle events only. */
  execute(
    executionId?: string,
    executorIdentity?: ToolEventExecutorIdentity,
    selectedReferences?: readonly CapabilityResultReference[],
    executionFreshness?: import("../../../orchestration/worker-capabilities/contracts.js").WorkerCapabilityExecutionFreshness,
    admittedOperationIds?: readonly string[],
  ): Promise<RegisteredToolNormalInvocationResult>;
}>;

export type RegisteredToolNormalInvocationPreparation =
  | RegisteredToolPreparedNormalInvocation
  | RegisteredToolNormalInvocationRejection;

export type RegisteredToolNormalInvocationPayloadLifecyclePhase =
  | "started"
  | "completed"
  | "failed";

export type RegisteredToolNormalInvocationPayloadLifecycleResult =
  | Readonly<{ status: "emitted" }>
  | RegisteredToolNormalInvocationRejection;

export type RegisteredToolPreparedNormalInvocationPayloadLifecycle = Readonly<{
  status: "prepared";
  /** Canonical execution identity for client lifecycle events only. */
  emit(
    executionId?: string,
    executorIdentity?: ToolEventExecutorIdentity,
  ): Readonly<{ status: "emitted" }>;
}>;

export type RegisteredToolNormalInvocationPayloadLifecyclePreparation =
  | RegisteredToolPreparedNormalInvocationPayloadLifecycle
  | RegisteredToolNormalInvocationRejection;

export type RegisteredToolNormalInvocationExecutor = Readonly<{
  operations: readonly RegisteredToolNormalInvocationProjection[];
  restore(snapshot: unknown): Promise<RegisteredToolNormalInvocationPreparation>;
  /** Prepares client-only rejection reporting for a registered source handle. */
  prepareRejectionEvent(
    input: Readonly<{
      handle: RegisteredToolNormalInvocationHandle;
      controls: Readonly<Record<string, unknown>>;
      intent?: string;
    }>,
  ): RegisteredToolPreparedNormalInvocation["emitRejection"] | undefined;
  /**
   * Emits the existing client payload lifecycle without exposing the bound
   * tool name or payload parameter to the profile that owns model context.
   */
  emitPayloadLifecycle(
    input: Readonly<{
      handle: RegisteredToolNormalInvocationHandle;
      controls: Readonly<Record<string, unknown>>;
      /** Client-facing lifecycle metadata; never part of tool parameters. */
      intent?: string;
      phase: RegisteredToolNormalInvocationPayloadLifecyclePhase;
      errorCode?: string;
      payloadStage?: number;
      payloadStageCount?: number;
      outputParam?: string;
    }>,
  ): RegisteredToolNormalInvocationPayloadLifecycleResult;
  /**
   * Validates and materializes one payload lifecycle event without publishing
   * it. The prepared event can be released only after canonical admission.
   */
  preparePayloadLifecycle(
    input: Readonly<{
      handle: RegisteredToolNormalInvocationHandle;
      controls: Readonly<Record<string, unknown>>;
      /** Client-facing lifecycle metadata; never part of tool parameters. */
      intent?: string;
      phase: RegisteredToolNormalInvocationPayloadLifecyclePhase;
      errorCode?: string;
      payloadStage?: number;
      payloadStageCount?: number;
      outputParam?: string;
    }>,
  ): RegisteredToolNormalInvocationPayloadLifecyclePreparation;
  /**
   * Fully validates and normalizes an invocation without approval or tool
   * execution. The returned action fingerprint is safe for generic admission.
   */
  prepare(
    input: Readonly<{
      handle: RegisteredToolNormalInvocationHandle;
      controls: Readonly<Record<string, unknown>>;
      /** The host admitted this operation only. Normalization must resolve back to its captured operation. */
      requireSelectedOperation?: true;
      payload?: string;
      materializedParams?: Readonly<Record<string, string>>;
      /** Client-facing lifecycle metadata; never part of tool parameters. */
      intent?: string;
    }>,
  ): Promise<RegisteredToolNormalInvocationPreparation>;
  execute(
    input: Readonly<{
      handle: RegisteredToolNormalInvocationHandle;
      controls: Readonly<Record<string, unknown>>;
      payload?: string;
      materializedParams?: Readonly<Record<string, string>>;
      /** Client-facing lifecycle metadata; never part of tool parameters. */
      intent?: string;
    }>,
  ): Promise<RegisteredToolNormalInvocationResult>;
}>;

export type BoundOperation = Readonly<{
  registration: RegisteredToolNormalInvocation;
  operation: ToolNormalInvocationOperation;
  runtimePathBindings?: readonly Readonly<{
    param: string;
    default?: ".";
  }>[];
  payloadContextPlan?: RegisteredToolPayloadContextPlan;
  stagedPayloadPlan?: RegisteredToolStagedPayloadPlan;
}>;

/** Opt-in durable effect boundary used by non-interactive automation runs. */
export type RegisteredToolEffectPersistence = Readonly<{
  beforeEffect(input: Readonly<{
    executionId: string;
    actionFingerprint: string;
    source: Readonly<{ toolName: string; operationId: string; contractVersion: number }>;
    target: Readonly<{ toolName: string; operationId: string; contractVersion: number }>;
    effect: ToolNormalInvocationEffect;
  }>): Promise<object | void>;
  afterEffect(input: Readonly<{
    executionId: string;
    outcome: RegisteredToolNormalInvocationResult | Readonly<{ status: "uncertain"; error: string }>;
  }>): Promise<void>;
}>;

export type RegisteredToolNormalInvocationExecutorParams = Readonly<{
  toolResources?: RequestToolResources;
  registrations: readonly RegisteredToolNormalInvocation[];
  toolRegistry: Pick<ToolRegistry, "execute">;
  requestId: string;
  abortSignal: AbortSignal;
  sharedState?: ToolExecutionSharedState;
  toolPermissionMode: ToolPermissionMode;
  toolApprovalController?: ToolApprovalController;
  nextApprovalId(): string;
  onEvent?(name: string, payload: Record<string, unknown>): void;
  effectPersistence?: RegisteredToolEffectPersistence;
}>;

export type RegisteredToolNormalInvocationPayloadLifecycleInput = Parameters<
  RegisteredToolNormalInvocationExecutor["emitPayloadLifecycle"]
>[0];

export type RegisteredToolNormalInvocationExecutionInput = Parameters<
  RegisteredToolNormalInvocationExecutor["execute"]
>[0];

export type RegisteredToolNormalInvocationPreparationInput = Parameters<
  RegisteredToolNormalInvocationExecutor["prepare"]
>[0];
