import type { ResultContent } from "./result-content.js";
import type { ToolCatalogGroup } from "./tool-catalog-groups.js";
import type { ToolDevelopmentRole, ToolRoutingCapability } from "./tool-routing-compatibility.js";
export { isToolCatalogGroupId, TOOL_CATALOG_GROUP_ID_MAX_LENGTH, type ToolCatalogGroup } from "./tool-catalog-groups.js";
export type { ToolDevelopmentRole, ToolRoutingCapability } from "./tool-routing-compatibility.js";
import type { ToolResultBudget } from "./result-budget.js";
import type { ToolControlsRefinement } from "./controls-refinement.js";
import type { ToolExecutionAuthority, ToolExecutionBinding, ToolExecutionBindingContext } from "./tool-execution-binding.js";
export type { ToolExecutionAuthority, ToolExecutionBinding, ToolExecutionBindingContext } from "./tool-execution-binding.js";
import type { ToolContextTextField } from "./tool-context-text.js";
import type {
  ToolRequestWork,
  ToolRequestState,
  ToolRequestPreparationContext,
} from "./tool-request-resources.js";
import type {
  ToolPermissionMode,
  ToolRequiredPermissionMode,
} from "./tool-permission-mode.js";

import type { ModelStep } from "../shared/types.js";
import type { RequestExecutionPolicyId } from "../shared/request-execution-policy.js";
import type { RuntimeAttachmentKind } from "../shared/attachments.js";
import type {
  ToolImageEvidence,
  ToolMediaWriter,
  ToolRequestDisposer,
} from "./tool-media.js";
import type { ToolNormalInvocationContract } from "./normal-invocation/contracts.js";
import type { ToolFileOutputReporter } from "./file-output-presentation.js";

export type {
  ToolNormalInvocationApproval,
  ToolNormalInvocationAttachmentInput,
  ToolNormalInvocationArrayInput,
  ToolNormalInvocationBooleanInput,
  ToolNormalInvocationBoundedStringInput,
  ToolNormalInvocationContract,
  ToolNormalInvocationEnumInput,
  ToolNormalInvocationEffect,
  ToolNormalInvocationFixedValue,
  ToolNormalInvocationInput,
  ToolNormalInvocationInputValidation,
  ToolNormalInvocationNumberInput,
  ToolNormalInvocationOperation,
  ToolOperationResultReference,
  ToolNormalInvocationOutputChannels,
  ToolNormalInvocationOutputChannelRole,
  ToolNormalInvocationPayload,
  ToolNormalInvocationPropertyInput,
  ToolNormalInvocationScalarInput,
  ToolNormalInvocationUnboundedStringInput,
} from "./normal-invocation/contracts.js";

export type ToolExecutionEffect = import("./normal-invocation/contracts.js").ToolNormalInvocationEffect;

/** Bounded, content-free evidence from an implementation after its public abort race. */
export type ToolUnderlyingSettlement = Readonly<
  | { status: "fulfilled"; ok: boolean; errorCode?: string }
  | { status: "rejected"; errorCode: string }
>;

export type { ToolControlsRefinement } from "./controls-refinement.js";

export type ToolEventMetadataProjection = Readonly<{
  param: string;
  kind: "string" | "number" | "boolean" | "string_array" | "length";
  maxLength?: number;
  preserveWhitespace?: boolean;
  default?: string | number | boolean;
}>;

export type ToolEventLifecycleCopy = Readonly<{
  status: string;
  message: string;
}>;

export type ToolEventResultMetadataProjection = Readonly<{
  path: string;
  /** Optional bounded own-property selector within JSON content; requires path "content". */
  jsonPath?: string;
  kind: "preview" | "number" | "boolean";
}>;

export type ToolEventPresentation = Readonly<{
  metadata: Readonly<Record<string, ToolEventMetadataProjection>>;
  resultMetadata?: Readonly<Record<string, ToolEventResultMetadataProjection>>;
  lifecycle?: Readonly<{
    started?: ToolEventLifecycleCopy;
    completed?: ToolEventLifecycleCopy;
    failed?: ToolEventLifecycleCopy;
  }>;
}>;

export type ToolParamsByCommand = {
  discriminator: string;
  variants: Record<string, Record<string, string>>;
};

export type ToolPayloadChannelSpec = {
  params: string[];
  outputParam: string;
  generationMode: "raw_text";
  targetParam?: string;
  targetRole?: "payload_body" | "operation_target";
  contextScope?: "standard" | "target_only" | "target_with_artifacts";
  targetContext?: "bounded" | "full" | "full_numbered";
  responseFormat?: "json" | Record<string, unknown>;
  promptHint?: string;
  stages?: ToolPayloadChannelStageSpec[];
  groundingWindow?: number;
  requiresCurrentTargetObservation?: {
    targetParam: string;
    contentRequirement?: "any" | "full";
  };
};

export const TOOL_PAYLOAD_STAGE_LITERAL_OUTPUT_MAX_BYTES = 4_096;

export type ToolPayloadChannelStageSpec = {
  outputParam: string;
  contextScope?: "standard" | "target_only" | "target_with_artifacts";
  targetContext?: "bounded" | "full" | "full_numbered";
  responseFormat?: "json" | Record<string, unknown>;
  targetLineBoundProperties?: string[];
  promptHint?: string;
  includeMaterializedParams?: string[];
  minBytes?: number;
  minBytesOverride?: ToolPayloadChannelStageMinBytesOverride;
  literalOutput?: ToolPayloadChannelStageLiteralOutput;
};

export type ToolPayloadChannelStageMinBytesOverride = Readonly<{
  materializedParam: string;
  property: string;
  equals: string;
  minBytes: number;
}>;

export type ToolPayloadChannelStageLiteralOutput = Readonly<{
  when: Readonly<{
    materializedParam: string;
    property: string;
    equals: string;
  }>;
  value: string;
}>;

export type ToolRuntimePathBinding = Readonly<{
  operationId: string;
  param: string;
  base: "worker_working_directory";
  default?: ".";
}>;

export type ToolDefinition = {
  requiredPermissionMode?: ToolRequiredPermissionMode;
  /** Manifest-declared request routes; omission supports every route. */
  executionPolicies?: readonly RequestExecutionPolicyId[];
  /** Execution requires a captured model request; discovery alone grants no authority. */
  requiresRequestBinding?: true;
  name: string;
  /** Runtime-owned provenance used when presenting tools by plugin. */
  pluginName?: string;
  /** Optional manifest-owned plugin description for passive discovery. */
  pluginDescription?: string;
  /** Search-only vocabulary. Never used as an instruction or to authorize an operation. */
  searchKeywords?: readonly string[];
  description?: string;
  /** @deprecated Use catalogGroups for discovery. */
  routingCapability?: ToolRoutingCapability;
  /** @deprecated Omit in plugins. Only native tools may skip a redundant controls step. */
  controlsRefinement?: ToolControlsRefinement;
  catalogGroups?: ToolCatalogGroup[];
  executionEffect?: ToolExecutionEffect;
  /** @deprecated Legacy metadata only. Role selection belongs to the model. */
  developmentRoles?: ToolDevelopmentRole[];
  eventPresentation?: ToolEventPresentation;
  params: Record<string, string>;
  paramsByCommand?: ToolParamsByCommand;
  payloadChannelSpec?: ToolPayloadChannelSpec;
  runtimePathBindings?: ToolRuntimePathBinding[];
};

export type CanonicalToolDefinitionDeclaration = Omit<
  ToolDefinition,
  "params" | "executionEffect"
> & {
  params?: never;
  executionEffect?: never;
};

export type ToolExecutionRequestContext = Readonly<{
  agentMode: "fast" | "reasoning" | "deep";
  toolPermissionMode: ToolPermissionMode;
  modelPreference?: Readonly<{
    profileId: string;
    scope?: "main" | "all";
  }>;
}>;

export type ToolRequestAttachment = Readonly<{
  id: string;
  kind: RuntimeAttachmentKind;
  mimeType: string;
  absolutePath: string;
  name?: string;
  size?: number;
}>;

/** Minimal config-filtered tool fact; consumers project it for their own context. */
export type ToolAvailabilityEntry = Readonly<{
  toolName: string;
  pluginName?: string;
  pluginDescription?: string;
  operationId: string;
  summary: string;
  priority?: number;
  catalogGroups: readonly ToolCatalogGroup[];
  effect?: ToolExecutionEffect;
}>;

export type PluginToolAvailabilityEntry = Omit<ToolAvailabilityEntry, "effect"> & Readonly<{
  /** @deprecated No longer populated. Use catalog terms and descriptions. */
  priority?: number;
  /** @deprecated No longer populated. Discover operations from the available tool catalog. */
  referenceSourceOperationIds?: readonly string[];
}>;

export type ToolExecutionSharedState = {
  activeDirectory?: string;
  currentSessionId?: string;
  requestContext?: ToolExecutionRequestContext;
  requestAttachments?: readonly ToolRequestAttachment[];
  /** Read-only request-effective catalog; never projected to a model directly. */
  availableTools?: readonly PluginToolAvailabilityEntry[];
  runtimePaths?: {
    rootDir?: string;
    runtimeDir?: string;
    agentWorkDir?: string;
    sessionsDir?: string;
    workspaceDir?: string;
    sharedDir?: string;
    compiledDir?: string;
    traceFile?: string;
  };
};

export type RuntimeToolPathLocation =
  | "agent_work"
  | "workspace"
  | "runtime_root"
  /** Explicit opt-in for read-only tools that inspect arbitrary host paths. */
  | "host_system";

export type RuntimeToolPathErrorCode =
  | "runtime_tool_path_required"
  | "runtime_tool_path_null_byte"
  | "runtime_tool_path_namespace_invalid"
  | "runtime_tool_path_location_required"
  | "runtime_tool_path_root_unavailable"
  | "runtime_tool_path_workspace_unavailable"
  | "runtime_tool_path_outside_configured_roots"
  | "runtime_tool_path_symlink_escape"
  | "runtime_tool_path_canonicalization_failed"
  | "runtime_tool_path_traversal"
  | "runtime_tool_path_outside_working_directory";

export type RuntimeToolPathError = TypeError &
  Readonly<{ code: RuntimeToolPathErrorCode }>;

export type ResolvedRuntimeToolPath = Readonly<{
  location: RuntimeToolPathLocation;
  rootPath: string;
  absolutePath: string;
  relativePath: string;
  logicalPath: string;
}>;

export type RuntimeToolPathResolver = Readonly<{
  resolve(
    rawPath: unknown,
    options?: Readonly<{
      defaultPath?: string;
      requirePath?: boolean;
      allowedLocations?: readonly RuntimeToolPathLocation[];
    }>,
  ): ResolvedRuntimeToolPath;
}>;

export type ToolModelInvoker = Readonly<{
  invokeText(
    input: Readonly<{
      modelStep: ModelStep;
      instructions?: string;
      prompt: string;
      timeoutReason: string;
      format?: "json" | Record<string, unknown>;
    }>,
  ): Promise<string>;
}>;

export type ToolExecutionContext = {
  /** Host-captured authority; never populated from model-supplied tool parameters. */
  executionAuthority?: ToolExecutionAuthority;
  /** Delivery-envelope measurement; unrelated to the model context budget. */
  resultBudget?: ToolResultBudget;
  requestWork?: ToolRequestWork;
  requestState?: ToolRequestState;
  media?: ToolMediaWriter;
  onRequestDispose?: ToolRequestDisposer;
  abortSignal?: AbortSignal;
  sharedState?: ToolExecutionSharedState;
  /** Runtime-owned path interpretation and containment authority. */
  runtimePathResolver?: RuntimeToolPathResolver;
  /** Optional host presentation channel; never add its data to tool results. */
  reportFileOutput?: ToolFileOutputReporter;
  backupBeforeFileMutation?: ToolRequestPreparationContext["backupBeforeFileMutation"];
  /** Trusted request-bound service for tools whose own implementation uses a model. */
  modelInvoker?: ToolModelInvoker;
};

export type ToolImplementation = (
  params: Record<string, unknown>,
  context?: ToolExecutionContext,
) => Promise<ToolImplementationOutput>;

export type ToolCallAdapterInput = {
  tool: string;
  params: Record<string, unknown>;
};

export type ToolCallAdapter = {
  preparePayload?: import("./tool-payload-preparation.js").ToolPayloadPreparation;
  /** Unwrap a verified host-bound payload for the declared content-byte limit. */
  payloadContent?: (input: ToolCallAdapterInput) => string;
  /** Fields introduced after an already sealed payload was prepared. Restore validation only. */
  savedPayloadOmissions?: (input: ToolCallAdapterInput) => readonly string[];
  normalizeCall?: (input: ToolCallAdapterInput) => ToolCall;
  validateCall?: (
    input: ToolCallAdapterInput,
  ) => { error: string; repairHint?: string } | null;
  /** Request-captured execution authority; never projected into model controls. */
  executionBinding?: (
    input: ToolCallAdapterInput,
    context: ToolExecutionBindingContext,
  ) => ToolExecutionBinding | Promise<ToolExecutionBinding>;
};

export type ToolModule = {
  definition: ToolDefinition;
  implementation: ToolImplementation;
  adapter?: ToolCallAdapter;
  normalInvocation: ToolNormalInvocationContract;
};

type ToolModuleDeclarationBase = Omit<
  ToolModule,
  "definition" | "normalInvocation"
>;

export type ToolModuleDeclaration = ToolModuleDeclarationBase & {
  definition: CanonicalToolDefinitionDeclaration;
  normalInvocation: ToolNormalInvocationContract;
  /** Shared callback identity groups already selected modules for one request. */
  prepareRequest?: ToolModuleRequestPreparation;
  discoverCapabilities?: import("./tool-request-discovery.js").ToolCapabilityDiscovery;
};

export type ToolModuleRequestPreparation = (
  modules: readonly ToolModuleDeclaration[],
  context?: ToolRequestPreparationContext,
) => Promise<readonly ToolModuleDeclaration[]>;

export type RegisteredToolNormalInvocation = Readonly<{
  toolName: string;
  definition: ToolDefinition;
  contract: ToolNormalInvocationContract;
  adapter?: ToolCallAdapter;
}>;

export type ToolCall = {
  tool: string;
  params: Record<string, unknown>;
  clientStatus?: string;
};

export type ToolActionSummary = {
  type: string;
  target?: string;
  details?: string;
};

export type ToolObservationKind =
  | "stable_fact"
  | "volatile_external"
  | "task_result";

export type ToolObservationCarryPolicy = "always" | "never";

export type AuthoritativePlannedWorkTaskResultRole =
  | "authoritative_project_handoff"
  | "authoritative_planned_work_handoff_v1";
export type ToolObservationTaskResultRole =
  | AuthoritativePlannedWorkTaskResultRole
  | "supplemental_follow_up";

export type ToolObservationMeta = {
  kind: ToolObservationKind;
  carryPolicy: ToolObservationCarryPolicy;
  taskResultRole?: ToolObservationTaskResultRole;
};

export type ToolEventMetadata = {
  [key: string]: unknown;
};

export type ToolExecutionResult = ToolImplementationOutput & { tool: string };

export type ToolImplementationOutput = ResultContent & {
  change?: Readonly<ResultContent>;
  /** Opt-in delivery contract, supported only by a context-aware host. */
  contextTextFields?: readonly ToolContextTextField[];
  /** Set only when this failed operation was interrupted by its caller's signal. */
  interruption?: "aborted";
  media?: readonly ToolImageEvidence[];
  ok: boolean;
  /** @deprecated Omit this field. Report the operation outcome in ok and content. */
  progress?: boolean;
  /** @deprecated Omit this field. Return the actual result in content. */
  producedNewInformation?: boolean;
  actions?: ToolActionSummary[];
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  data?: {
    hasData?: boolean;
    itemCount?: number;
    /** @deprecated Describe confirmed changes in content or change. */
    mutationEvidence?: boolean;
    /** @deprecated Return observations in content or structured data. */
    currentStateEvidence?: boolean;
    /** @deprecated Describe an unchanged result in content. */
    stateAlreadySatisfied?: boolean;
    /** @deprecated Omit this field. The host controls retention. */
    observationMeta?: ToolObservationMeta;
    eventMeta?: ToolEventMetadata;
    [key: string]: unknown;
  };
  error?: string;
  errorCode?: string;
};
