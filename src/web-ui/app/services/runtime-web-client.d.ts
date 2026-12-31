import type { SocketConnectionPreview, SocketConnectionStatus, SocketConnectionChange, SocketConnectionImport } from "../../../runtime/socket-connection/contracts.js";
import type { AgentRequests } from "./runtime-web-client/agents.js";
import type { TableRequests } from "./runtime-web-client/tables.js";
import type { RuntimeMaintenanceClient } from "./runtime-web-client/runtime-maintenance.js";
import type { ChatgptAccountRequests } from "./runtime-web-client/chatgpt-accounts.js";
import type { MemoryEmbeddingConnectionInput } from "../../local-runtime/memory-embedding-connection-input.js";
import type { StepTimeoutRequests } from "./runtime-web-client/step-timeout.js";
import type { ModelParameterRequests } from "./runtime-web-client/model-parameters.js";
import type { NotificationRequests } from "./runtime-web-client/notifications.js";
import type { SparkChatRequests } from "./runtime-web-client/spark-chat.js";
import type { SandboxHostPreparation, SandboxHostStatus, SandboxObservation } from "../../../runtime/command-sandbox/host/readiness.js";
import type { ProjectRestoreClient } from "./runtime-web-client/project-restore.js";
import type { ProjectChangesClient } from "./runtime-web-client/project-changes.js";
import type { ProjectRequests } from "./runtime-web-client/projects.js";
import type { ToolApprovalRequests } from "./runtime-web-client/tool-approvals.js";
import type { ConversationSandboxFileClient } from "./runtime-web-client/sandbox-files.js";
export type { CommandResult } from "./runtime-web-client/sandbox-files.js";
import type { ConversationFileClient } from "./runtime-web-client/conversation-files.js";
import type { AutomationRequests } from "./runtime-web-client/automations.js";
import type { ModelRemovalInput } from "../../local-runtime/model-removal.js";
import type { ModelSetupInput } from "../../local-runtime/model-setup-input.js";
import type { SetupEmbeddingInput } from "../../local-runtime/setup-embedding-input.js";
import type {
  UpdateSchedulerJobInput,
  SchedulerJob,
  SchedulerRun,
} from "../../../runtime/scheduler/contracts.js";
import type { CreateWebScheduleJobInput } from "../../schedule-creation-contract.js";
import type { LearningCandidateRecord } from "../../../runtime/long-term-memory/maturation/contracts.js";
import type {
  LearningBatch,
  LearningBatchSummary,
  PassiveLearningPreferences,
  PassiveLearningStatus,
} from "../../../runtime/passive-learning/contracts.js";

export declare function parseJsonResponseText(
  text: string,
  context: string,
): Record<string, unknown>;

export declare class RuntimeWebClientError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly payload: unknown;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      payload?: unknown;
    },
  );
}

export type LongTermMemoryRecord = Readonly<{
  id: string;
  content: string;
  tags: readonly string[];
  origin: string;
  savedFromChat?: true;
  createdAt: string;
  updatedAt: string;
  [key: string]: unknown;
}>;

export type LongTermMemoryPage = Readonly<{
  items: readonly LongTermMemoryRecord[];
  total: number;
  status?: Readonly<{
    enabled: boolean;
    available: boolean;
  }>;
}>;

export type LongTermMemoryRecordResponse = Readonly<{
  record: LongTermMemoryRecord;
}>;

export type RuntimeAvailability =
  | { status: "ready" }
  | {
      status: "setup_required";
      code: "runtime_configuration_required";
      message: string;
      recovery?: "configuration" | "configuration_file";
    };

export type RuntimeModelCatalogResponse = Record<string, unknown> & {
  defaultProfileId: string;
  profiles: Record<string, unknown>[];
  availability: RuntimeAvailability;
};

export declare function createRuntimeWebClient(options: {
  getConfig: () => Record<string, unknown> | null;
  getEnvironmentId: () => string;
  fetchImpl?: typeof fetch;
  origin?: string;
  onMemoryDeleted?: (environmentId: string, id: string) => Promise<unknown> | void;
}): AgentRequests & TableRequests & {
  supportsSparkChat: SparkChatRequests["supportsSparkChat"];
  loadSparkChat: SparkChatRequests["loadSparkChat"];
  configureSparkChat: SparkChatRequests["configureSparkChat"];
  createSparkHandoffSession: SparkChatRequests["createSparkHandoffSession"];
  markSparkMessagesRead: SparkChatRequests["markSparkMessagesRead"];
  supportsNotifications: NotificationRequests["supportsNotifications"];
  listNotifications: NotificationRequests["listNotifications"];
  markNotificationsRead: NotificationRequests["markNotificationsRead"];
  markAutomationReportRead: NotificationRequests["markAutomationReportRead"];
  saveNotificationPreferences: NotificationRequests["saveNotificationPreferences"];
  supportsToolApprovals: ToolApprovalRequests["supportsToolApprovals"];
  listToolApprovals: ToolApprovalRequests["listToolApprovals"];
  decideToolApproval: ToolApprovalRequests["decideToolApproval"];
  supportsSystemHostConnection(): boolean;
  getSocketConnection(environmentId: string): Promise<{ connection: SocketConnectionStatus }>;
  getSocketPhoneAuthority(environmentId: string): Promise<{ authority: import("../../../bridge/remote-authority/index.js").RemoteAuthorityStatus }>;
  changeSocketPhoneAuthority(action: "invite" | "revoke", expectedRevision: number, environmentId: string): Promise<{
    authority?: import("../../../bridge/remote-authority/index.js").RemoteAuthorityStatus;
    invitation?: import("../../../runtime/socket-connection/phone-pairing.js").UnifiedPhoneInvitation;
    payload?: string; qrDataUrl?: string;
  }>;
  previewSocketConnection(bundle: unknown, environmentId: string): Promise<{ preview: SocketConnectionPreview }>;
  changeSocketConnection(action: "connect" | "pause" | "resume" | "forget", input: SocketConnectionImport | SocketConnectionChange, environmentId: string): Promise<{ connection: SocketConnectionStatus }>;
  getSystemHostConnection(): Promise<Record<string, unknown>>;
  acceptSystemHostCollectionConsent(): Promise<Record<string, unknown>>;
  requestSystemHostPermissions(input: Record<string, unknown>): Promise<Record<string, unknown>>;
  connectLocalSystemHost(): Promise<Record<string, unknown>>;
  requestSystemHostStoreConnection(): Promise<Record<string, unknown>>;
  downloadSystemHostSetup(
    platform: "windows" | "macos" | "linux",
    options?: { purpose?: "learning" },
  ): Promise<Record<string, unknown>>;
  createSystemHostPairing(): Promise<Record<string, unknown>>;
  revokeSystemHostConnection(): Promise<Record<string, unknown>>;
  supportsChatgptAccounts: ChatgptAccountRequests["supportsChatgptAccounts"];
  listChatgptAccounts: ChatgptAccountRequests["listChatgptAccounts"];
  startChatgptAttempt: ChatgptAccountRequests["startChatgptAttempt"];
  retryChatgptAttempt: ChatgptAccountRequests["retryChatgptAttempt"];
  getChatgptAttempt: ChatgptAccountRequests["getChatgptAttempt"];
  cancelChatgptAttempt: ChatgptAccountRequests["cancelChatgptAttempt"];
  disconnectChatgptAccount: ChatgptAccountRequests["disconnectChatgptAccount"];
  acknowledgeChatgptPlan: ChatgptAccountRequests["acknowledgeChatgptPlan"];
  listChatgptModels: ChatgptAccountRequests["listChatgptModels"];
  loadRestorePoints: ProjectRestoreClient["loadRestorePoints"];
  loadRestoreFiles: ProjectRestoreClient["loadRestoreFiles"];
  previewRestoreFiles: ProjectRestoreClient["previewRestoreFiles"];
  applyRestoreFiles: ProjectRestoreClient["applyRestoreFiles"];
  supportsProjectChanges: ProjectChangesClient["supportsProjectChanges"];
  loadProjectOperationChanges: ProjectChangesClient["loadProjectOperationChanges"];
  loadProjectChanges: ProjectChangesClient["loadProjectChanges"];
  loadProjectChangeDiff: ProjectChangesClient["loadProjectChangeDiff"];
  supportsProjects: ProjectRequests["supportsProjects"];
  inspectStepTimeout: StepTimeoutRequests["inspectStepTimeout"];
  previewModelParameters: ModelParameterRequests["previewModelParameters"];
  increaseStepTimeout: StepTimeoutRequests["increaseStepTimeout"];
  listProjects: ProjectRequests["listProjects"];
  browseProjectFolders: ProjectRequests["browseProjectFolders"];
  createProject: ProjectRequests["createProject"];
  deleteProject: ProjectRequests["deleteProject"];
  createProjectSession: ProjectRequests["createProjectSession"];
  inspectModelConnection(input: Record<string, unknown>, environmentId?: string): Promise<{ connection: { models: readonly string[] } }>;
  getRuntimeSetup(environmentId?: string): Promise<Record<string, unknown>>;
  saveRuntimeSetup(
    input: {
      provider: string;
      model: string;
      baseUrl?: string;
      apiKey?: string;
      deferActivation?: boolean;
    },
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  saveRuntimeSetupEmbedding(
    input: SetupEmbeddingInput,
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  getRuntimePlugins(environmentId?: string): Promise<Record<string, unknown>>;
  inspectRuntimePlugin(input: Record<string, unknown>, environmentId?: string): Promise<Record<string, unknown>>;
  installRuntimePlugin(input: Record<string, unknown>, environmentId?: string): Promise<Record<string, unknown>>;
  checkPluginUpdates(input: { manual: boolean }, environmentId?: string): Promise<Record<string, unknown>>;
  reviewPluginUpdate(input: { pluginId: string; ref: string }, environmentId?: string): Promise<Record<string, unknown>>;
  applyPluginUpdate(input: { pluginId: string; ref: string; digest: string; reviewId: string; confirmed: true }, environmentId?: string): Promise<Record<string, unknown>>;
  removeRuntimePlugin(input: { pluginId: string }, environmentId?: string): Promise<Record<string, unknown>>;
  setRuntimePlugin(
    input: { pluginId: string; capabilityId?: string; enabled: boolean },
    environmentId?: string,
    setupRevision?: string,
  ): Promise<Record<string, unknown>>;
  applyRuntimeConfiguration(
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  supportsSchedules(): boolean;
  supportsAutomations: AutomationRequests["supportsAutomations"];
  listAutomations: AutomationRequests["listAutomations"];
  createAutomation: AutomationRequests["createAutomation"];
  getAutomationDraft: AutomationRequests["getAutomationDraft"];
  mutateAutomationDraft: AutomationRequests["mutateAutomationDraft"];
  deleteAutomationDraft: AutomationRequests["deleteAutomationDraft"];
  validateAutomation: AutomationRequests["validateAutomation"];
  publishAutomation: AutomationRequests["publishAutomation"];
  setAutomationActive: AutomationRequests["setAutomationActive"];
  setAutomationPermission: AutomationRequests["setAutomationPermission"];
  getAutomationCatalog: AutomationRequests["getAutomationCatalog"];
  startAutomationRun: AutomationRequests["startAutomationRun"];
  listAutomationRuns: AutomationRequests["listAutomationRuns"];
  getAutomationRun: AutomationRequests["getAutomationRun"];
  stopAutomationRun: AutomationRequests["stopAutomationRun"];
  rerunAutomationRun: AutomationRequests["rerunAutomationRun"];
  listSchedules(environmentId?: string): Promise<{ jobs: SchedulerJob[] }>;
  getSchedule(
    jobId: string,
    environmentId?: string,
  ): Promise<{ job: SchedulerJob }>;
  listScheduleRuns(
    jobId: string,
    environmentId?: string,
    page?: { cursor?: string; limit?: number },
  ): Promise<{ runs: SchedulerRun[]; nextCursor: string | null }>;
  listRecentScheduleRuns(
    environmentId?: string,
    page?: { cursor?: string; limit?: number },
  ): Promise<{ runs: SchedulerRun[]; nextCursor: string | null }>;
  createSchedule(
    input: CreateWebScheduleJobInput,
    environmentId?: string,
  ): Promise<{ job: SchedulerJob }>;
  updateSchedule(
    jobId: string,
    input: UpdateSchedulerJobInput,
    environmentId?: string,
  ): Promise<{ job: SchedulerJob }>;
  scheduleAction(
    jobId: string,
    action: "pause" | "resume" | "cancel" | "run-now",
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  loadCommandResults: ConversationSandboxFileClient["loadCommandResults"];
  listSandboxFiles: ConversationSandboxFileClient["listSandboxFiles"];
  readSandboxFile: ConversationSandboxFileClient["readSandboxFile"];
  downloadSandboxFile: ConversationSandboxFileClient["downloadSandboxFile"];
  supportsConversationFiles(): boolean;
  loadConversationFile: ConversationFileClient["loadConversationFile"];
  openConversationFile: NonNullable<
    ConversationFileClient["openConversationFile"]
  >;
  conversationFileUrl: ConversationFileClient["conversationFileUrl"];
  supportsRuntimeMaintenance: RuntimeMaintenanceClient["supportsRuntimeMaintenance"];
  resetRuntimeSessions: RuntimeMaintenanceClient["resetRuntimeSessions"];
  clearRuntimeLogs: RuntimeMaintenanceClient["clearRuntimeLogs"];
  getRuntimeStatus(environmentId?: string): Promise<Record<string, unknown>>;
  getRuntimeLogs(lines?: number, environmentId?: string): Promise<Record<string, unknown>>;
  getSystemHealth(): Promise<Record<string, unknown>>;
  listModels(environmentId?: string): Promise<RuntimeModelCatalogResponse>;
  getAgentMode(environmentId?: string): Promise<Record<string, unknown>>;
  setAgentMode(
    mode: string,
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  attachmentPreviewUrl(options: {
    environmentId: string;
    sessionId: string;
    storageRef: string;
    id: string;
    mimeType: string;
  }): string;
  deleteAttachment(options: {
    environmentId: string;
    sessionId: string;
    storageRef: string;
    id: string;
    mimeType: string;
  }): Promise<void>;
  uploadAttachment(options: {
    environmentId: string;
    sessionId: string;
    name: string;
    mimeType: string;
    file: Blob;
  }): Promise<Record<string, unknown>>;
  loadWebConfig(): Promise<Record<string, unknown>>;
  listSessions(environmentId?: string, page?: Record<string, unknown>): Promise<Record<string, unknown>>;
  loadSession(
    sessionId: string,
    environmentId?: string,
    page?: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  getSessionPermission(sessionId: string, environmentId?: string): Promise<Record<string, unknown>>;
  setSessionPermission(sessionId: string, mode: string, environmentId?: string): Promise<Record<string, unknown>>;
  markSessionRead(options: {
    sessionId: string;
    environmentId?: string;
    readThroughMessageId?: number | string | null;
    readThroughRequestId?: string;
  }): Promise<Record<string, unknown>>;
  clearSessionMessages(
    sessionId: string,
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  deleteSession(
    sessionId: string,
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  fetchRequestEvents(options: {
    requestId: string;
    sessionId?: string;
    afterSeq?: number;
    environmentId?: string;
  }): Promise<unknown[]>;
  stopChatRequest(options: {
    requestId: string;
    sessionId: string;
    environmentId?: string;
  }): Promise<{ accepted: boolean; reason?: string }>;
  postChatMessage(options: {
    text: string;
    command?: import("../../../runtime/commands/contracts.js").RuntimeCommandInvocation;
    attachments: unknown[];
    environmentId?: string;
    sessionId: string;
    agentMode: string;
    toolPermissionMode: string;
    initializeSessionPermission?: boolean;
    modelPreference?: Record<string, unknown> | null;
    reasoningPreference?: import("../../../shared/model-reasoning.js").ModelReasoningPreference;
  }): Promise<string>;
  listRuntimeCommands(): Promise<{ commands: readonly import("../../../runtime/commands/contracts.js").RuntimeCommandDefinition[] }>;
  loadModelSetup(environmentId?: string): Promise<Record<string, unknown>>;
  addRuntimeModel(
    input: ModelSetupInput,
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  removeRuntimeModel(
    input: ModelRemovalInput,
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  updateRuntimeProvider(
    input: {
      providerId: string;
      expectedRevision: string;
      baseUrl?: string;
      keepAlive?: string;
      apiKeyEnv?: string;
      accountRef?: string;
    },
    environmentId?: string,
  ): Promise<{ ok: true; providerId: string; restartRequired: true }>;
  removeRuntimeProvider(
    input: { providerId: string; expectedRevision: string },
    environmentId?: string,
  ): Promise<{ ok: true; providerId: string; restartRequired: true }>;
  getToolSandboxHome(environmentId?: string): Promise<{
    ok: true; enabled: boolean | null;
    preparation: import("../../../runtime/command-sandbox/host/readiness.js").SandboxHostPreparation;
  }>;
  getToolSandboxPreparation(): Promise<{ ok: true; preparation: SandboxHostPreparation; observation?: SandboxObservation }>;
  getToolSandboxHost(): Promise<{ status: SandboxHostStatus; observation?: SandboxObservation }>;
  prepareToolSandboxHost(): Promise<{ status: SandboxHostStatus; observation?: SandboxObservation }>;
  updateToolSandboxHost(): Promise<{ status: SandboxHostStatus; observation?: SandboxObservation }>;
  supportsToolSandboxAutoUpdate(): boolean;
  getToolSandboxAutoUpdate(): Promise<{ok: true; available: boolean; enabled: boolean}>;
  setToolSandboxAutoUpdate(enabled: boolean): Promise<{ok: true; available: boolean; enabled: boolean}>;
  loadConfigDashboard(
    environmentId?: string,
    options?: { settled?: boolean },
  ): Promise<Record<string, unknown>>;
  saveConfigFile(options: {
    environmentId?: string;
    kind: string;
    id: string;
    config: unknown;
    expectedRevision?: string;
  }): Promise<Record<string, unknown>>;
  supportsSessionMemories(): boolean;
  listSessionMemories(options: {
    sessionId: string;
    environmentId?: string;
    signal?: AbortSignal;
  }): Promise<{
    items: import("../../../runtime/long-term-memory/contracts.js").SessionMemoryReport["items"];
    failedRequestIds: readonly string[];
    deletedRequestIds?: readonly string[];
    pending: boolean;
  }>;
  loadLongTermMemoryStatus(
    environmentId?: string,
    options?: { includeUsage?: boolean },
  ): Promise<Record<string, unknown>>;
  discoverLongTermMemoryModels(options: {
    environmentId?: string;
    providerId: string;
  }): Promise<Record<string, unknown>>;
  enableLongTermMemory(options: {
    environmentId?: string;
    providerId: string;
    model: string;
    profileId?: string;
    emitClientEvents: boolean;
  }): Promise<Record<string, unknown>>;
  saveMemoryEmbeddingConnection(
    input: MemoryEmbeddingConnectionInput,
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  saveMemoryEmbeddingProfile(
    input: { providerId: string; model: string; label: string },
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  removeMemoryEmbeddingProfile(
    input: { profileId: string },
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  disableLongTermMemory(
    environmentId?: string,
  ): Promise<Record<string, unknown>>;
  listLongTermMemories(options?: {
    environmentId?: string;
    limit?: number;
    offset?: number;
    origin?: "passive_observation";
    signal?: AbortSignal;
  }): Promise<LongTermMemoryPage>;
  searchLongTermMemories(options: {
    environmentId?: string;
    query: string;
    limit?: number;
    offset?: number;
    signal?: AbortSignal;
  }): Promise<LongTermMemoryPage>;
  createLongTermMemory(options: {
    environmentId?: string;
    content: string;
    tags: readonly string[];
  }): Promise<LongTermMemoryRecordResponse>;
  updateLongTermMemory(options: {
    environmentId?: string;
    id: string;
    content: string;
    tags: readonly string[];
    expectedUpdatedAt: string;
  }): Promise<LongTermMemoryRecordResponse>;
  deleteLongTermMemory(options: {
    environmentId?: string;
    id: string;
  }): Promise<Record<string, unknown>>;
  loadPassiveLearning(
    environmentId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; status: PassiveLearningStatus }>;
  configurePassiveLearning(
    input: Partial<PassiveLearningPreferences>,
    environmentId?: string,
  ): Promise<{ ok: true; status: PassiveLearningStatus }>;
  restartPassiveLearningCollection(
    environmentId?: string,
  ): Promise<{ ok: true; status: PassiveLearningStatus }>;
  clearPassiveLearningPending(
    environmentId?: string,
  ): Promise<{ ok: true; status: PassiveLearningStatus }>;
  listPassiveLearningCandidates(
    environmentId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; items: Omit<LearningCandidateRecord, "embedding">[] }>;
  listPassiveLearningBatches(
    environmentId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; items: LearningBatchSummary[] }>;
  loadPassiveLearningBatch(
    id: string,
    environmentId?: string,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: true; batch: LearningBatch }>;
};
