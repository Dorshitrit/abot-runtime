import type { SessionProject } from "./project-binding.js";
import type { ToolPermissionMode } from "../capabilities/tool-permission-mode.js";
import type { OutputStopReason } from "../shared/completion-disposition.js";
import type { SessionReference } from "../shared/session-references.js";
import type { AgentMode } from "../shared/types.js";

import type { RuntimeAttachmentReference } from "../shared/attachments.js";
import type { SessionMemoryCheckpoint } from "./memory/contracts.js";
import type {
  SessionApprovalPresentation,
  SessionRequestLifecycleRecord,
  SessionRequestLifecycleSnapshot,
} from "./request-lifecycle/contracts.js";

export type SessionMessageRole = "user" | "assistant";
export type SessionMessageSource =
  | "user"
  | "request"
  | "agent_bridge"
  | "cron"
  | "co_worker";
export type SessionMessageTaskType = string;
export type SessionMessageGrounding = "conversation" | "tool_observation";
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
export type SessionThinkingTraceStatus =
  | "completed"
  | "timeout"
  | "aborted"
  | "error";

export type SessionArtifactPathInput = {
  target: string;
  sourceRequestId: string;
  sourceExecutionId: string;
};

export type SessionArtifactPath = SessionArtifactPathInput & {
  createdAt: string;
  updatedAt: string;
};

export type SessionMessageObservationMeta = {
  kind: ToolObservationKind;
  carryPolicy: ToolObservationCarryPolicy;
  taskResultRole?: ToolObservationTaskResultRole;
};

export type SessionContextEntryKind = "tool_observation";

export type SessionContextEntry = {
  id: string;
  kind: SessionContextEntryKind;
  content: string;
  createdAt: string;
  requestId?: string;
  observationMeta: SessionMessageObservationMeta;
};

export type SessionThinkingTraceEntry = {
  sequence: number;
  step: string;
  status: SessionThinkingTraceStatus;
  text: string;
};

export type SessionRequestStatus =
  | "streaming"
  | "awaiting_approval"
  | "completed"
  | "failed";

export type SessionRuntimeEvent = {
  seqNo: number;
  type: string;
  requestId: string;
  timestamp: string;
  payload: Record<string, unknown>;
};

export type SessionRequestRecord = {
  lifecycle?: SessionRequestLifecycleRecord;
  requestId: string;
  sessionId: string;
  /** Absent for legacy records and records recreated by late event appends. */
  generation?: string;
  status: SessionRequestStatus;
  createdAt: string;
  updatedAt: string;
  lastSeqNo: number;
  events: SessionRuntimeEvent[];
};

export type SessionRequestFinalState =
  | {
      status: "completed";
      output: unknown;
      outputStopReason?: OutputStopReason;
      sessionReferences?: readonly SessionReference[];
      disposition?: "blocked";
      completedAt: number;
    }
  | {
      status: "failed";
      error: unknown;
      details?: { stoppedResponse: string };
      completedAt: number;
    };

export type SessionRequestReplay = {
  lifecycle?: SessionRequestLifecycleSnapshot;
  requestId: string;
  sessionId: string;
  generation?: string;
  events: Record<string, unknown>[];
  finalState: SessionRequestFinalState | null;
};

export type SessionListItem = {
  toolPermissionMode?: ToolPermissionMode;
  kind?: import("./spark-session.js").SessionKind;
  project?: SessionProject;
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  lastMessagePreview: string;
  lastMessageAt: number | null;
  latestMessageId: string | number | null;
  latestAssistantMessageId: string | number | null;
};

export type SessionListResult = {
  sessions: SessionListItem[];
  nextCursor: string | null;
};

export type SessionSnapshotMessage = {
  outputStopReason?: OutputStopReason;
  sessionReferences?: readonly SessionReference[];
  kind?: "tool_approval_request" | "terminal";
  approvalRequest?: SessionApprovalPresentation;
  initiative?: import("./assistant-initiative.js").AssistantInitiative;
  schedule?: import("./schedule-metadata.js").ScheduleMessageReference;
  id: string | number;
  sessionId: string;
  role: SessionMessageRole;
  text: string;
  source: SessionMessageSource;
  createdAt: number;
  requestId: string | null;
  cronJobId: string | null;
  cronTitle: string | null;
  triggerType: string | null;
  attachments?: RuntimeAttachmentReference[];
};

export type SessionSnapshotRequest = {
  lifecycle?: SessionRequestLifecycleSnapshot;
  requestId: string;
  sessionId: string;
  status: SessionRequestStatus;
  createdAt: number;
  updatedAt: number;
  lastSeqNo: number;
  events: Record<string, unknown>[];
  finalState: SessionRequestFinalState | null;
};

export type SessionSnapshot = {
  toolPermissionMode?: ToolPermissionMode;
  modelSelection?: import("./model-selection.js").SessionModelSelection;
  kind?: import("./spark-session.js").SessionKind;
  project?: SessionProject;
  sessionId: string;
  title: string;
  messages: SessionSnapshotMessage[];
  requests: SessionSnapshotRequest[];
  nextCursor: string | null;
  newerCursor?: string | null;
  messageIndex?: import("./snapshot.js").SessionMessageIdentity[];
};

export type SessionDeleteResult = {
  sessionId: string;
  deleted: boolean;
  deletedMessages: number;
  deletedRequests: number;
};

export type SessionMessagesClearResult = {
  sessionId: string;
  cleared: boolean;
  deletedMessages: number;
  deletedRequests: number;
  updatedAt: number;
};

export type SessionMessageDeleteResult = {
  sessionId: string;
  messageId: string;
  deleted: boolean;
  updatedAt: number;
  deletedRequestId?: string;
  deletedRequestEvents?: number;
};

export type SessionMessage = {
  outputStopReason?: OutputStopReason;
  sessionReferences?: readonly SessionReference[];
  kind?: "tool_approval_request" | "terminal";
  approvalRequest?: SessionApprovalPresentation;
  initiative?: import("./assistant-initiative.js").AssistantInitiative;
  schedule?: import("./schedule-metadata.js").ScheduleMessageReference;
  id: string;
  role: SessionMessageRole;
  content: string;
  createdAt: string;
  source?: SessionMessageSource;
  taskType?: SessionMessageTaskType;
  requestId?: string;
  cronJobId?: string;
  cronTitle?: string;
  triggerType?: string;
  grounding?: SessionMessageGrounding;
  observationMeta?: SessionMessageObservationMeta;
  observationContent?: string;
  executionReceipt?: import("./memory/turn-execution-receipt.js").TurnExecutionReceipt;
  thinkingTrace?: SessionThinkingTraceEntry[];
  attachments?: RuntimeAttachmentReference[];
};

export type SessionRecord = {
  /** Selection for future interactive turns. Absent on older sessions, which start in Ask. */
  toolPermissionMode?: ToolPermissionMode;
  kind?: import("./spark-session.js").SessionKind;
  assistantInitiativeReceipts?: readonly string[];
  project?: SessionProject;
  automationOrigin?: import("./automation-session-origin.js").AutomationSessionOrigin;
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  lastAgentMode: AgentMode;
  runtimeModeId?: string;
  messageCount: number;
  messages: SessionMessage[];
  artifactPaths?: SessionArtifactPath[];
  contextEntries?: SessionContextEntry[];
  requests?: SessionRequestRecord[];
  sessionMemoryCheckpoint?: SessionMemoryCheckpoint;
  executionSessionMemoryCheckpoint?: SessionMemoryCheckpoint;
};
