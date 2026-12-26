import type WebSocket from "ws";
import type { ToolPermissionMode } from "../capabilities/tool-permission-mode.js";
import type { CompletedOutputSink, OutputStopReason } from "../shared/completion-disposition.js";
import type { SessionReference } from "../shared/session-references.js";
import type { SessionCreationOptions } from "../sessions/project-binding.js";

import type {
  AgentMode,
  ModelReasoningLevel,
  ModelStep,
} from "../shared/types.js";
import type {
  ContextBuckets,
  ModelContextMessage,
} from "../sessions/context-window.js";
import type {
  SessionArtifactPathInput,
  SessionContextEntryKind,
  SessionDeleteResult,
  SessionListResult,
  SessionMessageDeleteResult,
  SessionMessageGrounding,
  SessionMessageObservationMeta,
  SessionMessageRole,
  SessionMessageSource,
  SessionMessageTaskType,
  SessionMessagesClearResult,
  SessionRecord,
  SessionRequestReplay,
  SessionSnapshot,
  SessionThinkingTraceEntry,
} from "../sessions/types.js";
import type { SessionMemoryRepository } from "../sessions/memory/contracts.js";
import type {
  ModelGatewayInputTokenCountParams,
  ModelGatewayInputTokenCountResult,
  ModelGatewayEmbeddingParams,
  ModelGatewayEmbeddingResult,
  ModelGatewayPolicyConfig,
  ModelPreference,
  ModelReasoningPreference,
  ModelTokenUsage,
  ModelStructuredOutputRepair,
} from "../model-gateway/types.js";
import type { RuntimeAttachmentStore } from "./attachments/store.js";
import type { RuntimeAttachmentReference } from "../shared/attachments.js";
import type { StreamCallbacks } from "../model-gateway/client-stream-parser.js";
import type {
  ToolCall,
  ToolCallAdapter,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
  ToolExecutionSharedState,
  ToolImplementation,
  ToolUnderlyingSettlement,
  RegisteredToolNormalInvocation,
} from "../capabilities/tool-types.js";
import type { RequestLifecycleState } from "./orchestration/lifecycle/request-lifecycle.js";
import type { RuntimeModelExecutionPolicies } from "./config/model-execution-policy.js";
import type { LongTermMemoryService } from "./long-term-memory/contracts.js";

export type RuntimePaths = {
  rootDir: string;
  runtimeDir: string;
  agentWorkDir: string;
  sessionsDir: string;
  attachmentsDir: string;
  workspaceDir: string;
  sharedDir: string;
  compiledDir: string;
  traceFile: string;
};

export type RuntimeTimeouts = {
  requestTimeoutMs?: number;
  requestInactivityTimeoutMs?: number;
  modelStepTimeoutMs?: number;
  streamInactivityTimeoutMs?: number;
};

export type RuntimeLogRotationConfig = {
  maxFileSizeMb: number;
  maxFiles: number;
  maxAgeDays: number;
};

export type RuntimeLoggingConfig = {
  enabled: boolean;
  rotation: RuntimeLogRotationConfig;
};

export type RuntimeModelConfig = ModelGatewayPolicyConfig;

export type RuntimeRequestRunnerConfig = {
  /** Absolute path resolved from requestRunner.configRef in runtime config. */
  configPath: string;
};

export type RuntimePluginConfig = {
  /** Exact plugin IDs; never interpreted as capability IDs or wildcards. */
  disabledPluginIds?: string[];
  enabled?: boolean;
  allow?: string[];
  deny?: string[];
};

export type RuntimeLongTermMemoryConfig = {
  enabled: boolean;
  emitClientEvents: boolean;
  embeddingProfileId?: string;
  maxRecallCallsPerRequest?: number;
};

export type RuntimeConfig = {
  runtimeId: string;
  agentBridgeUrl: string;
  agentBridgeToken?: string;
  modelGatewayUrl: string;
  toolSandboxEnabled?: boolean;
  /** Resolved host configuration inputs to omit from isolated project copies. */
  sandboxProtectedConfigPaths?: readonly string[];
  paths: RuntimePaths;
  webUi?: { pageSize: number };
  logging?: RuntimeLoggingConfig;
  timeouts?: RuntimeTimeouts;
  plugins?: RuntimePluginConfig;
  longTermMemory?: RuntimeLongTermMemoryConfig;
  models?: RuntimeModelConfig;
  modelExecutionPolicies?: RuntimeModelExecutionPolicies;
  requestRunner: RuntimeRequestRunnerConfig;
  modelPreference?: ModelPreference;
  featureFlags?: Record<string, boolean | number | string>;
};

export type RuntimeHostStartOptions = {
  runtimeConfig?: RuntimeConfig;
  runtimeId?: string;
  agentBridgeUrl?: string;
  agentBridgeToken?: string;
  eventSinkFactory?: EventSinkFactory;
  modelGatewayClient?: ModelGatewayClient;
  sessionStore?: SessionStore;
  attachmentStore?: RuntimeAttachmentStore;
  longTermMemoryService?: LongTermMemoryService;
  toolRegistry?: ToolRegistry;
};

export type RuntimeHostHandle = {
  /** Optional for custom hosts; default hosts expose scheduler startup readiness. */
  ready?: Promise<void>;
  stop: () => Promise<void>;
};

export type RuntimeHost = {
  start: (options?: RuntimeHostStartOptions) => RuntimeHostHandle;
};

export type AppendSessionMessageOptions = {
  outputStopReason?: OutputStopReason;
  sessionReferences?: readonly SessionReference[];
  schedule?: import("../sessions/schedule-metadata.js").ScheduleMessageReference;
  lastAgentMode?: AgentMode;
  grounding?: SessionMessageGrounding;
  observationMeta?: SessionMessageObservationMeta;
  observationContent?: string;
  executionReceipt?: import("../sessions/memory/turn-execution-receipt.js").TurnExecutionReceipt;
  thinkingTrace?: SessionThinkingTraceEntry[];
  source?: SessionMessageSource;
  taskType?: SessionMessageTaskType;
  requestId?: string;
  cronJobId?: string;
  cronTitle?: string;
  triggerType?: string;
  attachments?: RuntimeAttachmentReference[];
};

export type AppendSessionContextEntryOptions = {
  kind: SessionContextEntryKind;
  content: string;
  observationMeta: SessionMessageObservationMeta;
  requestId?: string;
};

export type SessionStore = SessionMemoryRepository & {
  requestLifecycle?: import("../sessions/request-lifecycle/contracts.js").SessionRequestLifecycleStore;
  assertInteractiveSession?: (sessionId: string) => Promise<void>;
  createAutomationSession?: (
    sessionId: string,
    origin: import("../sessions/automation-session-origin.js").AutomationSessionOrigin,
  ) => Promise<import("../sessions/automation-session-origin.js").AutomationSessionHandle>;
  runAsAutomationSession?: <T>(
    handle: import("../sessions/automation-session-origin.js").AutomationSessionHandle,
    task: () => Promise<T>,
  ) => Promise<T>;
  /** Trusted attempt ownership; never exposed by interactive session routes. */
  releaseAutomationSession?: (handle: import("../sessions/automation-session-origin.js").AutomationSessionHandle) => void;
  /** Adapter-owned cleanup of abandoned internal transcripts only. */
  reconcileAutomationSessions?: (
    cleanupAttachments: (sessionId: string) => Promise<void>,
    onError: (sessionId: string, error: unknown) => void,
  ) => Promise<void>;
  createAssistantConversation?: (
    sessionId: string,
    input: import("../sessions/assistant-initiative.js").CreateAssistantConversationInput,
  ) => Promise<SessionRecord>;
  appendAssistantInitiative?: (
    sessionId: string,
    input: import("../sessions/assistant-initiative.js").CreateAssistantConversationInput,
  ) => Promise<SessionRecord>;
  getOrCreateSession: (
    sessionId: string,
    options?: SessionCreationOptions,
  ) => Promise<SessionRecord>;
  getAllSessions: () => Promise<SessionRecord[]>;
  /** Managed ordinary-client projection. The owner filters Agent sessions before pagination. */
  listOrdinary?: SessionStore["listSessions"];
  listSessions: (params?: {
    limit?: number;
    cursor?: string | null;
  }) => Promise<SessionListResult>;
  sessionHistory?: import("../sessions/search/source.js").SessionHistorySource;
  getSessionById: (sessionId: string) => Promise<SessionRecord | null>;
  getSessionSnapshot: (
    sessionId: string,
    options?: import("../sessions/snapshot.js").SessionSnapshotOptions,
  ) => Promise<SessionSnapshot | null>;
  getRequestReplayById: (
    requestId: string,
    afterSeq?: number,
    sessionIdHint?: string,
    scope?: "session",
  ) => Promise<SessionRequestReplay | null>;
  updateSessionTitle: (
    sessionId: string,
    title: string,
  ) => Promise<SessionRecord | null>;
  setSessionToolPermissionMode?: (
    sessionId: string,
    mode: ToolPermissionMode,
  ) => Promise<ToolPermissionMode | null>;
  updateSessionRuntimeMode?: (
    sessionId: string,
    runtimeModeId: string | null,
  ) => Promise<SessionRecord | null>;
  appendMessage: (
    sessionId: string,
    role: SessionMessageRole,
    content: string,
    options?: AppendSessionMessageOptions,
  ) => Promise<SessionRecord>;
  appendContextEntry?: (
    sessionId: string,
    options: AppendSessionContextEntryOptions,
  ) => Promise<SessionRecord>;
  upsertArtifactPaths?: (
    sessionId: string,
    inputs: readonly SessionArtifactPathInput[],
  ) => Promise<SessionRecord>;
  startRequestStream: (
    sessionId: string,
    requestId: string,
  ) => Promise<SessionRecord>;
  appendRequestEvent: (
    sessionId: string,
    requestId: string,
    payload: Record<string, unknown>,
  ) => Promise<SessionRecord>;
  deleteSession: (sessionId: string) => Promise<boolean>;
  deleteSessionWithStats: (sessionId: string) => Promise<SessionDeleteResult>;
  /** File-backed stores may retain derived files after an interrupted transcript deletion. */
  purgeDeletedSessionSidecars?: (sessionId: string) => Promise<void>;
  resetSession: (sessionId: string) => Promise<SessionRecord | null>;
  clearSessionMessages: (
    sessionId: string,
  ) => Promise<SessionMessagesClearResult | null>;
  deleteMessage: (
    sessionId: string,
    messageId: string,
  ) => Promise<SessionRecord | null>;
  deleteMessageWithStats: (
    sessionId: string,
    messageId: string,
  ) => Promise<SessionMessageDeleteResult | null>;
};

export type ConversationContextProvider = {
  buildContextBuckets: (
    session: SessionRecord,
    options?: {
      maxConversationMessages?: number;
      maxToolObservationMessages?: number;
      includeRecentConversation?: boolean;
      includeRecentConversationAcrossTaskResults?: boolean;
    },
  ) => ContextBuckets;
  buildContextWindow: (
    session: SessionRecord,
    maxMessages?: number,
  ) => ModelContextMessage[];
};

export type ToolExecutionOptions = {
  executionAuthority?: ToolExecutionContext["executionAuthority"];
  /** Opaque internal admission from the normal-invocation boundary. */
  trustedEffectAdmission?: object;
  /** Trusted lifecycle observer; abort may settle the result before the implementation. */
  onUnderlyingSettlement?: (settled: Promise<ToolUnderlyingSettlement>) => void;
  requestWork?: ToolExecutionContext["requestWork"];
  requestState?: ToolExecutionContext["requestState"];
  media?: ToolExecutionContext["media"];
  resultBudget?: ToolExecutionContext["resultBudget"];
  onRequestDispose?: ToolExecutionContext["onRequestDispose"];
  /** Trusted request snapshot, never parsed from a model tool payload. */
  requestWorkingDirectory?: string;
  abortSignal?: AbortSignal;
  sharedState?: ToolExecutionContext["sharedState"];
  modelInvoker?: ToolExecutionContext["modelInvoker"];
  reportFileOutput?: ToolExecutionContext["reportFileOutput"];
};

export type { ToolPermissionMode } from "../capabilities/tool-permission-mode.js";

export type ToolApprovalRequest = {
  requestId: string;
  approvalId: string;
  call: ToolCall;
  meta?: Record<string, unknown>;
};

export type ToolApprovalDecision = {
  approved: boolean;
  reason?: string;
};

export type ToolApprovalController = {
  requestToolApproval: (
    request: ToolApprovalRequest,
    options?: { abortSignal?: AbortSignal },
  ) => Promise<ToolApprovalDecision>;
};

export type ToolRegistry = {
  /** Availability metadata for configuration/grants, without executable request binding. */
  discoverOperations?: () => Promise<readonly RegisteredToolNormalInvocation[]>;
  /** Build an isolated availability/execution snapshot before model projection. */
  prepareRequest?: (
    context?: import("../capabilities/tool-request-resources.js").ToolRequestPreparationContext,
  ) => Promise<ToolRegistry>;
  listDefinitions: () => ToolDefinition[];
  /** The sole config-filtered availability snapshot for ordinary invocation. */
  listNormalInvocations?: () => readonly RegisteredToolNormalInvocation[];
  getDefinition: (name: string) => ToolDefinition | undefined;
  getAdapter?: (name: string) => ToolCallAdapter | undefined;
  hasToolsAvailable: () => boolean;
  getImplementations: () => Record<string, ToolImplementation>;
  prepareSharedState?: (
    sharedState?: ToolExecutionSharedState,
  ) => ToolExecutionSharedState;
  execute: (
    call: ToolCall,
    options?: ToolExecutionOptions,
  ) => Promise<ToolExecutionResult>;
};

export type SkillProvider = {
  getActionContext: (action: string) => Promise<string>;
};

export type WorkspaceProvider = {
  getSystemSummary: () => Promise<string>;
};

export type ModelGatewayInvokeParams = StreamCallbacks & {
  onIssue?: import("../model-gateway/protocol/model-issue.js").ModelIssueObserver;
  structuredOutputRepair?: ModelStructuredOutputRepair;
  text?: string;
  messages?: unknown;
  promptCacheBoundaryBeforeMessageIndex?: number;
  promptCacheScope?: string;
  agentMode: AgentMode;
  taskType?: string;
  modelStep?: ModelStep;
  modelOverride?: string;
  reasoningOverride?: ModelReasoningLevel;
  modelPreference?: ModelPreference;
  reasoningPreference?: ModelReasoningPreference;
  modelPolicy?: ModelGatewayPolicyConfig;
  abortSignal: AbortSignal;
  debugRequestId?: string;
  format?: "json" | Record<string, unknown>;
};

export type ModelGatewayRawInvokeParams = {
  promptCacheScope?: string;
  onIssue?: import("../model-gateway/protocol/model-issue.js").ModelIssueObserver;
  prompt: string;
  agentMode: AgentMode;
  taskType?: string;
  modelStep?: ModelStep;
  modelOverride?: string;
  reasoningOverride?: ModelReasoningLevel;
  modelPreference?: ModelPreference;
  reasoningPreference?: ModelReasoningPreference;
  modelPolicy?: ModelGatewayPolicyConfig;
  abortSignal: AbortSignal;
  debugRequestId?: string;
  format?: "json" | Record<string, unknown>;
};

export type ModelGatewayInvokeResult = {
  text: string;
  meta: Record<string, unknown>;
};

export type ModelGatewayRawInvokeResult = {
  text: string;
  meta: {
    status: number;
    outputLength: number;
    thinkingLength: number;
    providerCompletionReason?: string | null;
    usage?: ModelTokenUsage;
  };
};

export type ModelGatewayClient = {
  invoke: (
    params: ModelGatewayInvokeParams,
  ) => Promise<ModelGatewayInvokeResult>;
  invokeRaw: (
    params: ModelGatewayRawInvokeParams,
  ) => Promise<ModelGatewayRawInvokeResult>;
  /** Undefined means the selected provider keeps the existing estimator path. */
  countInputTokens?: (
    params: ModelGatewayInputTokenCountParams,
  ) => Promise<ModelGatewayInputTokenCountResult | undefined>;
  embed?: (
    params: ModelGatewayEmbeddingParams,
  ) => Promise<ModelGatewayEmbeddingResult>;
};

export type EventSink = {
  publish: (payload: Record<string, unknown>) => void | Promise<void>;
  event: (
    name: string,
    extra?: Record<string, unknown>,
  ) => void | Promise<void>;
  runtimeState: (state: RequestLifecycleState) => void | Promise<void>;
  token: (token: string) => void | Promise<void>;
  legacyToken: (text: string) => void | Promise<void>;
  thinkingDelta: (
    delta: string,
    accumulatedText: string,
  ) => void | Promise<void>;
  completed: CompletedOutputSink;
  failed: (
    error: string,
    details?: Record<string, unknown>,
  ) => void | Promise<void>;
  drain: () => Promise<void>;
  dispose: () => void;
};

export type EventSinkFactory = {
  create: (options: {
    requestId: string;
    ws: WebSocket;
    persist?: (payload: Record<string, unknown>) => Promise<unknown>;
  }) => EventSink;
};
