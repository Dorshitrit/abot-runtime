import type { ModelIssueObserver } from "./protocol/model-issue.js";
import type { ProviderContextOverflow } from "./protocol/provider-context-overflow.js";
import type { ProviderStreamDisconnection } from "./protocol/provider-stream-disconnection.js";
import type { ModelReasoningBudgetByMode } from "../shared/model-reasoning-modes.js";
export type { ModelReasoningBudgetByMode } from "../shared/model-reasoning-modes.js";
import type { ModelReasoningBudget, ModelReasoningPreference } from "../shared/model-reasoning.js";
export type { ModelReasoningBudget, ModelReasoningPreference } from "../shared/model-reasoning.js";
import type {
  AgentMode,
  ModelReasoningLevel,
  ModelStep,
} from "../shared/types.js";
import type { RuntimeAttachmentReference } from "../shared/attachments.js";
import type { ModelParameterControls, ModelParameterDiagnostic, ModelParameterProfileCatalog, ResolvedModelParameters } from "../shared/model-parameters.js";

/** Stable adapter identifier. Built-ins currently register `ollama`, `openai`, and `llamacpp`. */
export type ModelProvider = string;

export type ChatTextMessage = {
  role: "system" | "user" | "assistant";
  content: string;
  attachments?: ModelGatewayAttachment[];
  toolCalls?: never;
};

export type ModelGatewayToolCall = Readonly<{
  /** Canonical call identity shared with the matching result. */
  callId: string;
  /** Provider-safe function name shared with the matching result. */
  name: string;
  /** Exact JSON arguments. Provider projection must not semantically rewrite it. */
  arguments: string;
}>;

export type ChatAssistantToolCallMessage = Readonly<{
  role: "assistant";
  /** Tool action JSON lives only in toolCalls[].arguments. */
  content: "";
  toolCalls: readonly ModelGatewayToolCall[];
  attachments?: never;
}>;

export type ChatToolResultMessage = Readonly<{
  role: "tool";
  /** Exact output from the mechanically linked call. */
  content: string;
  toolCallId: string;
  toolName: string;
  attachments?: ModelGatewayAttachment[];
  toolCalls?: never;
}>;

export type ChatMessage =
  | ChatTextMessage
  | ChatAssistantToolCallMessage
  | ChatToolResultMessage;

export type ModelGatewayAttachment = RuntimeAttachmentReference & {
  data?: string;
  /** Request-local tool evidence; never persist or trace this attachment. */
  toolEvidence?: Readonly<{ executionId: string }>;
};

export type ModelGatewayJsonSchemaFormat = {
  type: "json_schema";
  /** Caller-owned compaction schemas may omit calibration prose while retaining model tuning. */
  calibrationInstructions?: "omit";
  name: string;
  schema: Record<string, unknown>;
  /** One self-contained local definition that may be written inline for enforcement or repair classification. */
  inlineableDefinition?: string;
  description?: string;
  strict?: boolean;
  /**
   * Subsets of `schema` offered for this attempt, most complete first. `schema`
   * itself is unchanged, so a provider whose usual carrier enforces it ignores
   * them. A provider that enforces a response only within documented limits
   * sends the first subset that fits them as the enforced response, and keeps
   * its usual carrier and `schema` when none fits. The owning parser still
   * validates the original schema.
   */
  enforceableSubsets?: readonly Record<string, unknown>[];
  /**
   * Exact constraints that the owning parser/runtime enforces after generation.
   * A provider projector may remove only a listed keyword at the listed JSON
   * Pointer and must diagnose every removal. The Anthropic projector is the
   * approved exception: a tool schema it asks the provider to enforce loses
   * the array upper bound that grammar rejects (`maxItems`), and a subset it
   * sends as the enforced response loses every bound the provider documents
   * as unsupported (numeric ranges, string lengths, `minItems` above 1), with
   * a diagnostic for each removal.
   */
  postValidatedSchemaConstraints?: readonly Readonly<{
    keyword: "maxLength";
    path: string;
  }>[];
};

/** Text requests and caller-owned compaction schemas may isolate their instructions. */
export type ModelGatewayFormat =
  | "json"
  | ModelGatewayJsonSchemaFormat
  | Record<string, unknown>;

export type ModelPreferenceScope = "main" | "all";

export type ModelPreference = {
  profileId: string;
  scope?: ModelPreferenceScope;
};

export type ModelGatewayProfileConfig = {
  label?: string;
  configRef?: string;
  provider?: string;
  model: string;
  /** Declared physical context capacity. Required after profile materialization. */
  contextWindowTokens?: number;
  /** Explicit reasoning-control support, not a request to enable or disable thinking. */
  supportsThinking?: boolean;
  capabilities?: ModelGatewayProfileCapabilities;
  options?: Record<string, unknown>;
  generation?: ModelGenerationConfig;
  context?: ModelContextConfig;
  calibration?: Record<string, ModelStepCalibrationConfig>;
};

/** Provider/model binding for non-generative embedding requests. */
export type ModelGatewayEmbeddingProfileConfig = {
  label?: string;
  provider: string;
  model: string;
  options?: Record<string, unknown>;
};

export type ModelModality = "text" | "image" | "audio";

export type ModelGatewayProfileCapabilities = {
  inputModalities?: ModelModality[];
  outputModalities?: ModelModality[];
};

export type ModelGatewayProviderConfig = {
  type: ModelProvider;
  baseUrl?: string;
  apiKeyEnv?: string;
  keepAlive?: string;
  /** Provider-owned JSON configuration outside the shared transport fields. */
  settings?: Record<string, unknown>;
};

export type ModelGenerationConfig = {
  parameters?: ModelParameterControls;
  /** Derived normalization diagnostics; never forwarded to provider payloads. */
  parameterDiagnostics?: readonly ModelParameterDiagnostic[];
  temperature?: number;
  topP?: number;
  reasoningEffort?: ModelReasoningLevel;
  reasoningBudget?: ModelReasoningBudget;
  reasoningBudgetByMode?: ModelReasoningBudgetByMode;
};

export type ModelTokenEstimationConfig = {
  asciiCharactersPerToken?: number;
  nonAsciiBytesPerToken?: number;
  messageOverheadTokens?: number;
};

export type ModelFormatTokenAccountingConfig = {
  mode: "none" | "estimate";
  fixedOverheadTokens?: number;
};

export type ModelContextConfig = {
  formatTokenAccounting?: ModelFormatTokenAccountingConfig;
  tokenEstimation?: ModelTokenEstimationConfig;
};

export type ModelGatewayPolicyDefaults = {
  overrideClientPreference?: boolean;
  profileId?: string;
  roles?: Record<string, string>;
  steps?: Record<string, string>;
  context?: ModelContextConfig;
};

export type ModelInvocationProfileConfig = {
  profileId: string;
  generation?: ModelGenerationConfig;
  context?: ModelContextConfig;
  format?: ModelGatewayFormat;
};

export type ModelStepCalibrationConfig = {
  profileId?: string;
  timeoutMs?: number;
  generation?: ModelGenerationConfig;
  context?: ModelContextConfig;
  format?: ModelGatewayFormat;
  instructions?: string[];
};

export type ModelGatewayPolicyConfig = {
  /** Internal output headroom derived from the request runner; not a model setting. */
  outputSafetyReserveTokens?: number;
  parameterProfiles?: ModelParameterProfileCatalog;
  providers?: Record<string, ModelGatewayProviderConfig>;
  profiles?: Record<string, ModelGatewayProfileConfig>;
  embeddingProfiles?: Record<string, ModelGatewayEmbeddingProfileConfig>;
  invocationProfiles?: Record<string, ModelInvocationProfileConfig>;
  defaults?: ModelGatewayPolicyDefaults;
};

export type ModelGatewayEmbeddingRequest = {
  profileId?: unknown;
  texts?: unknown;
  debugRequestId?: unknown;
  modelPolicy?: ModelGatewayPolicyConfig;
};

export type ModelGatewayEmbeddingParams = Readonly<{
  profileId: string;
  texts: readonly string[];
  modelPolicy?: ModelGatewayPolicyConfig;
  abortSignal: AbortSignal;
  debugRequestId?: string;
}>;

export type ModelGatewayEmbeddingResult = Readonly<{
  profileId: string;
  provider: ModelProvider;
  model: string;
  modelFingerprint: string;
  dimensions: number;
  vectors: readonly (readonly number[])[];
}>;

export type ResolvedEmbeddingProfile = Readonly<{
  id: string;
  label: string;
  providerId: string;
  provider: ModelProvider;
  providerConfig: ModelGatewayProviderConfig;
  model: string;
  options: Readonly<Record<string, unknown>>;
}>;

/** Caller-observed format failure; applies to this repair attempt only. */
export type ModelStructuredOutputRepair = "json_schema_violation";

export type ModelGatewayRequest = {
  text?: string;
  prompt?: string;
  messages?: unknown;
  /** Positions of producer-declared, invocation-wide system references in this request only. */
  invocationContextMessageIndices?: readonly number[];
  /** Request-local exclusive prefix boundary in messages; never persisted in history. */
  promptCacheBoundaryBeforeMessageIndex?: number;
  /** Stable conversation identity for provider cache partitioning; never prompt content. */
  promptCacheScope?: string;
  debugRequestId?: string;
  agentMode?: AgentMode | string;
  taskType?: string;
  modelStep?: ModelStep | string;
  modelOverride?: string;
  reasoningOverride?: ModelReasoningLevel | string;
  reasoningPreference?: ModelReasoningPreference;
  format?: unknown;
  structuredOutputRepair?: ModelStructuredOutputRepair;
  modelPreference?: ModelPreference;
  modelPolicy?: ModelGatewayPolicyConfig;
};

export type ModelGatewayInputTokenCountParams = {
  onIssue?: ModelIssueObserver;
  /** Local capability hint only; the gateway still resolves and verifies the provider. */
  provider: ModelProvider;
  text?: string;
  messages?: unknown;
  promptCacheBoundaryBeforeMessageIndex?: number;
  promptCacheScope?: string;
  agentMode: AgentMode;
  taskType?: string;
  modelStep?: ModelStep;
  modelOverride?: string;
  reasoningOverride?: ModelReasoningLevel;
  reasoningPreference?: ModelReasoningPreference;
  modelPreference?: ModelPreference;
  modelPolicy?: ModelGatewayPolicyConfig;
  abortSignal: AbortSignal;
  debugRequestId?: string;
  format?: "json" | Record<string, unknown>;
  /** Must equal the invocation's marker: a count binds only to an identical request. */
  structuredOutputRepair?: ModelStructuredOutputRepair;
};

export type ModelGatewayInputTokenCountResult = Readonly<{
  inputTokens: number;
  profileId: string;
  provider: ModelProvider;
  model: string;
  contextWindowTokens: number;
  source: "provider_input_token_count";
}>;

export type ModelProfile = {
  id: string;
  label: string;
  providerId: string;
  provider: ModelProvider;
  providerConfig?: ModelGatewayProviderConfig;
  model: string;
  contextWindowTokens: number;
  /** Declared control support; false does not disable provider-default reasoning. */
  supportsThinking: boolean;
  capabilities: Required<ModelGatewayProfileCapabilities>;
  options: Record<string, unknown>;
  generation: ModelGenerationConfig;
  context: ModelContextConfig;
  calibration?: Record<string, ModelStepCalibrationConfig>;
};

export type ResolvedModelInvocation = {
  parameters?: ResolvedModelParameters;
  profile: ModelProfile;
  model: string;
  /** `none` is an explicit disable; only `undefined` permits adapter omission. */
  think?: ModelReasoningLevel;
  reasoningBudget?: ModelReasoningBudget;
  reasoningControlSource?: "invocation" | "request" | "configuration" | "agent-mode";
  format?: ModelGatewayFormat;
  instructions?: string[];
};

export type ModelGatewayEvent =
  | { type: "thinking"; text: string }
  | { type: "content"; text: string }
  | {
      type: "error";
      error: string;
      contextOverflow?: ProviderContextOverflow;
      providerDisconnection?: ProviderStreamDisconnection;
      providerCompletionReason?: "max_output_tokens" | "model_context_window_exceeded";
    }
  | {
      type: "done";
      done: true;
      doneReason: string | null;
      usage?: ModelTokenUsage;
    };

export type ModelTokenUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedInputTokens?: number;
  cacheWriteInputTokens?: number;
  cacheWriteInputTokensDetails?: {
    ttl30mTokens: number;
    ttl12hTokens: number;
  };
  reasoningTokens?: number;
};
