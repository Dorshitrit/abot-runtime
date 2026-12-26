import { projectSessionSnapshot, type SessionSnapshotOptions } from "./snapshot.js";
import { commitSessionToolPermissionMode, sessionPermissionCreationFields } from "./tool-permission-mode.js";
import type { ToolPermissionMode } from "../capabilities/tool-permission-mode.js";
import { randomUUID } from "node:crypto";
import { outputStopReasonFields } from "../shared/completion-disposition.js";
import { sessionReferenceFields } from "../shared/session-references.js";
import {
  AutomationSessionLockedError,
  createAutomationSessionAccess,
  hasAutomationSessionOrigin,
  type AutomationSessionHandle,
  type AutomationSessionOrigin,
} from "./automation-session-origin.js";
import { createAutomationSessionStore } from "./automation-session-store.js";
import { saveDurableSessionFile } from "./durable-session-commit.js";
import { cleanupSessionContinuations } from "./request-lifecycle/continuation-cleanup.js";
import { createSessionRequestLifecycle } from "./request-lifecycle/service.js";
import { SessionRequestReplayReader } from "./request-replay-reader.js";
import type { SessionRequestLifecycleStore } from "./request-lifecycle/contracts.js";
import {
  createAssistantConversationRecord,
  type CreateAssistantConversationInput,
} from "./assistant-initiative.js";
import {
  assertSessionProjectUnchanged,
  copySessionProject,
  type SessionCreationOptions,
} from "./project-binding.js";
import { getDefaultSessionsDir } from "../runtime/config/layout.js";
import {
  assertValidSessionArtifactPathInputs,
  upsertSessionArtifactPaths,
} from "./artifact-paths.js";
import {
  compactRequestEvents,
  getSessionRequest,
  isSameMessageId,
  normalizeCursor,
  normalizeLimit,
  normalizeSessionTitle,
  toEpochMs,
  toSessionListItem,
} from "./record/projection.js";
import {
  assertValidRequestId,
  assertValidSessionId,
  createContextEntryId,
  defaultCreateMessageId,
  pruneSupersededContextEntries,
} from "./record/rules.js";
import {
  deleteSessionFile,
  purgeDeletedSessionSidecars,
  ensureSessionsDir,
  loadAllSessionFiles,
  loadSessionFile,
  saveSessionFile,
} from "./session-store.js";
import type {
  SessionContextEntryKind,
  SessionArtifactPathInput,
  SessionMessageGrounding,
  SessionMessage,
  SessionMessageDeleteResult,
  SessionMessageObservationMeta,
  SessionMessageRole,
  SessionMessageSource,
  SessionMessageTaskType,
  SessionMessagesClearResult,
  SessionDeleteResult,
  SessionListResult,
  SessionRequestReplay,
  SessionRequestRecord,
  SessionRecord,
  SessionSnapshot,
  SessionThinkingTraceEntry,
} from "./types.js";
import type {
  SessionMemoryCheckpointCommit,
  SessionMemoryCheckpointCommitResult,
} from "./memory/contracts.js";
import { resolveSessionMemoryCheckpointCommit } from "./memory/rules.js";
import { clearSessionMemoryCheckpoints, setSessionMemoryCheckpoint } from "./memory/checkpoint-scope.js";
import { assertSessionKindUnchanged, sessionKindCreationFields } from "./spark-session.js";
import { appendAssistantInitiativeRecord } from "./assistant-initiative-append.js";
import type { AgentMode } from "../shared/types.js";

type SessionServiceOptions = {
  sessionsDir?: string;
  now?: () => Date;
  createMessageId?: (session: SessionRecord) => string;
};

function toIso(now: () => Date): string {
  return now().toISOString();
}

export class SessionService {
  readonly requestLifecycle: SessionRequestLifecycleStore;
  private readonly sessionsDir: string;
  private readonly requestReplay: SessionRequestReplayReader;
  private readonly automationAccess = createAutomationSessionAccess();
  private readonly automationSessions: ReturnType<typeof createAutomationSessionStore>;

  private readonly now: () => Date;

  private readonly createMessageId: (session: SessionRecord) => string;

  private readonly sessionMutationQueues = new Map<string, Promise<void>>();

  constructor(options: SessionServiceOptions = {}) {
    this.sessionsDir =
      options.sessionsDir || getDefaultSessionsDir(process.cwd());
    this.requestReplay = new SessionRequestReplayReader(
      this.sessionsDir, this.automationAccess.canAccess,
    );
    this.now = options.now || (() => new Date());
    this.automationSessions = createAutomationSessionStore({
      sessionsDir: this.sessionsDir, now: this.now, access: this.automationAccess,
      enqueue: this.runSessionMutation.bind(this),
    });
    this.createMessageId = options.createMessageId || defaultCreateMessageId;
    this.requestLifecycle = createSessionRequestLifecycle({
      sessionsDir: this.sessionsDir,
      now: this.now,
      createMessageId: this.createMessageId,
      enqueue: this.runSessionMutation.bind(this),
      read: this.getSessionById.bind(this),
      list: this.getAllSessions.bind(this),
    });
  }

  async assertInteractiveSession(sessionId: string): Promise<void> {
    assertValidSessionId(sessionId);
    const session = await loadSessionFile(this.sessionsDir, sessionId);
    if (session && hasAutomationSessionOrigin(session))
      throw new AutomationSessionLockedError();
  }

  async createAutomationSession(
    sessionId: string,
    origin: AutomationSessionOrigin,
  ): Promise<AutomationSessionHandle> {
    return this.automationSessions.create(sessionId, origin);
  }

  releaseAutomationSession(handle: AutomationSessionHandle): void {
    this.automationSessions.release(handle);
  }

  reconcileAutomationSessions(cleanupAttachments: (sessionId: string) => Promise<void>,
    onError: (sessionId: string, error: unknown) => void): Promise<void> {
    return this.automationSessions.reconcile(cleanupAttachments, onError);
  }

  runAsAutomationSession<T>(
    handle: AutomationSessionHandle,
    task: () => Promise<T>,
  ): Promise<T> {
    return this.automationAccess.run(handle, task);
  }

  async getOrCreateSession(
    sessionId: string,
    options: SessionCreationOptions = {},
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    const permission = sessionPermissionCreationFields(options);
    await ensureSessionsDir(this.sessionsDir);
    const existing = await loadSessionFile(this.sessionsDir, sessionId);
    if (existing) {
      this.automationAccess.assertAccess(sessionId, existing);
      assertSessionProjectUnchanged(existing, options.project);
      assertSessionKindUnchanged(existing, options.kind);
      return existing;
    }

    const timestamp = toIso(this.now);
    const session: SessionRecord = {
      id: sessionId,
      ...(options.project
        ? { project: copySessionProject(options.project) }
        : {}),
      ...sessionKindCreationFields(sessionId, options),
      ...permission,
      createdAt: timestamp,
      updatedAt: timestamp,
      lastAgentMode: "reasoning",
      messageCount: 0,
      messages: [],
    };
    await saveSessionFile(this.sessionsDir, session);
    return session;
  }

  async getAllSessions(): Promise<SessionRecord[]> {
    const sessions = await loadAllSessionFiles(this.sessionsDir);
    return sessions
      .filter((session) => this.automationAccess.canAccess(session.id, session))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async listSessions(
    params: {
      limit?: number;
      cursor?: string | null;
    } = {},
  ): Promise<SessionListResult> {
    const limit = normalizeLimit(params.limit);
    const offset = normalizeCursor(params.cursor);
    const sessions = await this.getAllSessions();
    const selected = sessions.slice(offset, offset + limit);
    const nextOffset = offset + selected.length;
    return {
      sessions: selected.map(toSessionListItem),
      nextCursor: nextOffset < sessions.length ? String(nextOffset) : null,
    };
  }

  async getSessionById(sessionId: string): Promise<SessionRecord | null> {
    assertValidSessionId(sessionId);
    await ensureSessionsDir(this.sessionsDir);
    const session = await loadSessionFile(this.sessionsDir, sessionId);
    return session && this.automationAccess.canAccess(sessionId, session)
      ? session
      : null;
  }

  async getSessionSnapshot(
    sessionId: string,
    options: SessionSnapshotOptions = {},
  ): Promise<SessionSnapshot | null> {
    const session = await this.getSessionById(sessionId);
    return session ? projectSessionSnapshot(session, options) : null;
  }

  getRequestReplayById(
    requestId: string,
    afterSeq = 0,
    sessionIdHint?: string,
    scope?: "session",
  ): Promise<SessionRequestReplay | null> {
    return this.requestReplay.read(requestId, afterSeq, sessionIdHint, scope);
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    const result = await this.deleteSessionWithStats(sessionId);
    return result.deleted;
  }

  async deleteSessionWithStats(
    sessionId: string,
  ): Promise<SessionDeleteResult> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, async () => {
      await ensureSessionsDir(this.sessionsDir);
      const session = await loadSessionFile(this.sessionsDir, sessionId);
      const deleted = await deleteSessionFile(this.sessionsDir, sessionId);
      return {
        sessionId,
        deleted,
        deletedMessages: deleted ? (session?.messages.length ?? 0) : 0,
        deletedRequests: deleted ? (session?.requests?.length ?? 0) : 0,
      };
    });
  }

  async purgeDeletedSessionSidecars(sessionId: string): Promise<void> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, () => purgeDeletedSessionSidecars(this.sessionsDir, sessionId));
  }

  async resetSession(sessionId: string): Promise<SessionRecord | null> {
    const result = await this.clearSessionMessages(sessionId);
    if (!result) {
      return null;
    }
    return this.getSessionById(sessionId);
  }

  async updateSessionTitle(
    sessionId: string,
    title: string,
  ): Promise<SessionRecord | null> {
    assertValidSessionId(sessionId);
    const normalizedTitle = normalizeSessionTitle(title);
    if (!normalizedTitle) {
      return this.getSessionById(sessionId);
    }
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getSessionById(sessionId);
      if (!session) {
        return null;
      }
      if (session.title === normalizedTitle) {
        return session;
      }
      session.title = normalizedTitle;
      session.updatedAt = toIso(this.now);
      await saveSessionFile(this.sessionsDir, session);
      return session;
    });
  }

  async setSessionToolPermissionMode(sessionId: string, mode: ToolPermissionMode): Promise<ToolPermissionMode | null> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, async () => commitSessionToolPermissionMode(
      await this.getSessionById(sessionId), mode, (record) => saveSessionFile(this.sessionsDir, record),
    ));
  }

  async updateSessionRuntimeMode(
    sessionId: string,
    runtimeModeId: string | null,
  ): Promise<SessionRecord | null> {
    assertValidSessionId(sessionId);
    const normalizedModeId =
      typeof runtimeModeId === "string" ? runtimeModeId.trim() : "";
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getOrCreateSession(sessionId);
      if (normalizedModeId) {
        if (session.runtimeModeId === normalizedModeId) {
          return session;
        }
        session.runtimeModeId = normalizedModeId;
      } else {
        if (!session.runtimeModeId) {
          return session;
        }
        delete session.runtimeModeId;
      }
      session.updatedAt = toIso(this.now);
      await saveSessionFile(this.sessionsDir, session);
      return session;
    });
  }

  async clearSessionMessages(
    sessionId: string,
  ): Promise<SessionMessagesClearResult | null> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getSessionById(sessionId);
      if (!session) {
        return null;
      }
      const deletedMessages = session.messages.length;
      const deletedRequests = session.requests?.length ?? 0;
      const hadDurableRequests = session.requests?.some(
        (request) => request.lifecycle,
      );
      const updatedAt = toIso(this.now);
      session.messages = [];
      session.messageCount = 0;
      session.requests = [];
      session.contextEntries = [];
      session.artifactPaths = [];
      clearSessionMemoryCheckpoints(session);
      delete session.runtimeModeId;
      session.updatedAt = updatedAt;
      if (hadDurableRequests)
        await saveDurableSessionFile(this.sessionsDir, session);
      else await saveSessionFile(this.sessionsDir, session);
      await cleanupSessionContinuations(this.sessionsDir, sessionId);
      return {
        sessionId,
        cleared: deletedMessages > 0 || deletedRequests > 0,
        deletedMessages,
        deletedRequests,
        updatedAt: toEpochMs(updatedAt),
      };
    });
  }

  async appendMessage(
    sessionId: string,
    role: SessionMessageRole,
    content: string,
    options: {
      lastAgentMode?: AgentMode;
      grounding?: SessionMessageGrounding;
      observationMeta?: SessionMessageObservationMeta;
      observationContent?: string;
      outputStopReason?: SessionMessage["outputStopReason"];
      sessionReferences?: SessionMessage["sessionReferences"];
      executionReceipt?: SessionMessage["executionReceipt"];
      thinkingTrace?: SessionThinkingTraceEntry[];
      source?: SessionMessageSource;
      taskType?: SessionMessageTaskType;
      requestId?: string;
      cronJobId?: string;
      schedule?: import("./schedule-metadata.js").ScheduleMessageReference;
      cronTitle?: string;
      triggerType?: string;
      attachments?: SessionMessage["attachments"];
    } = {},
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getOrCreateSession(sessionId);
      const createdAt = toIso(this.now);

      session.messages.push({
        id: this.createMessageId(session),
        role,
        content,
        createdAt,
        source: options.source,
        taskType: options.taskType,
        requestId: options.requestId,
        cronJobId: options.cronJobId,
        ...(options.schedule ? { schedule: options.schedule } : {}),
        cronTitle: options.cronTitle,
        triggerType: options.triggerType,
        attachments: options.attachments,
        grounding: options.grounding,
        observationMeta: options.observationMeta,
        observationContent: options.observationContent,
        ...outputStopReasonFields(role === "assistant" && options.outputStopReason),
        ...sessionReferenceFields(content, role === "assistant" && options.sessionReferences),
        ...(options.executionReceipt ? { executionReceipt: options.executionReceipt } : {}),
        thinkingTrace: options.thinkingTrace,
      });
      session.messageCount = session.messages.length;
      session.updatedAt = createdAt;
      if (options.lastAgentMode) {
        session.lastAgentMode = options.lastAgentMode;
      }

      await saveSessionFile(this.sessionsDir, session);
      return session;
    });
  }

  async createAssistantConversation(
    sessionId: string,
    input: CreateAssistantConversationInput,
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, () =>
      createAssistantConversationRecord({
        directory: this.sessionsDir,
        sessionId,
        input,
        now: this.now(),
      }),
    );
  }

  async appendAssistantInitiative(
    sessionId: string,
    input: CreateAssistantConversationInput,
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, () => appendAssistantInitiativeRecord({
      directory: this.sessionsDir, sessionId, input, now: this.now(),
    }));
  }

  async compareAndSwapSessionMemoryCheckpoint(
    sessionId: string,
    command: SessionMemoryCheckpointCommit,
  ): Promise<SessionMemoryCheckpointCommitResult> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getOrCreateSession(sessionId);
      const result = resolveSessionMemoryCheckpointCommit(session, command);
      if (!result.committed) {
        return result;
      }
      setSessionMemoryCheckpoint(session, result.checkpoint, command.scope);
      session.updatedAt = toIso(this.now);
      await saveSessionFile(this.sessionsDir, session);
      return result;
    });
  }

  async appendContextEntry(
    sessionId: string,
    options: {
      kind: SessionContextEntryKind;
      content: string;
      observationMeta: SessionMessageObservationMeta;
      requestId?: string;
    },
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getOrCreateSession(sessionId);
      const createdAt = toIso(this.now);
      const nextEntry = {
        id: createContextEntryId(session),
        kind: options.kind,
        content: options.content,
        createdAt,
        requestId: options.requestId,
        observationMeta: options.observationMeta,
      };

      session.contextEntries = [
        ...pruneSupersededContextEntries(
          session.contextEntries ?? [],
          nextEntry.observationMeta,
        ),
        nextEntry,
      ];
      session.updatedAt = createdAt;

      await saveSessionFile(this.sessionsDir, session);
      return session;
    });
  }

  async upsertArtifactPaths(
    sessionId: string,
    inputs: readonly SessionArtifactPathInput[],
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    assertValidSessionArtifactPathInputs(inputs);
    if (inputs.length === 0) {
      return this.getOrCreateSession(sessionId);
    }
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getOrCreateSession(sessionId);
      const updatedAt = toIso(this.now);
      session.artifactPaths = upsertSessionArtifactPaths(
        session.artifactPaths ?? [],
        inputs,
        updatedAt,
      );
      session.updatedAt = updatedAt;

      await saveSessionFile(this.sessionsDir, session);
      return session;
    });
  }

  async startRequestStream(
    sessionId: string,
    requestId: string,
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    assertValidRequestId(requestId);
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getOrCreateSession(sessionId);
      const timestamp = toIso(this.now);
      const existing = getSessionRequest(session, requestId);
      if (existing) {
        if (existing.lifecycle)
          throw new Error("request_lifecycle_command_required");
        existing.status = "streaming";
        existing.updatedAt = timestamp;
        existing.events = compactRequestEvents(existing.events);
        session.updatedAt = timestamp;
        await saveSessionFile(this.sessionsDir, session);
        return session;
      }

      const request: SessionRequestRecord = {
        requestId,
        sessionId,
        // Only an explicit new stream establishes a request lifetime.
        generation: randomUUID(),
        status: "streaming",
        createdAt: timestamp,
        updatedAt: timestamp,
        lastSeqNo: 0,
        events: [],
      };
      session.requests = [...(session.requests ?? []), request];
      session.updatedAt = timestamp;
      await saveSessionFile(this.sessionsDir, session);
      return session;
    });
  }

  async appendRequestEvent(
    sessionId: string,
    requestId: string,
    payload: Record<string, unknown>,
  ): Promise<SessionRecord> {
    assertValidSessionId(sessionId);
    assertValidRequestId(requestId);
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getOrCreateSession(sessionId);
      const timestamp = toIso(this.now);
      let request = getSessionRequest(session, requestId);
      if (request?.lifecycle)
        throw new Error("request_lifecycle_command_required");
      if (!request) {
        request = {
          requestId,
          sessionId,
          status: "streaming",
          createdAt: timestamp,
          updatedAt: timestamp,
          lastSeqNo: 0,
          events: [],
        };
        session.requests = [...(session.requests ?? []), request];
      }

      const type = typeof payload.type === "string" ? payload.type : "event";
      const seqNo = request.lastSeqNo + 1;
      const eventPayload = {
        ...payload,
        type,
        requestId,
        seqNo,
        timestamp,
      };

      request.lastSeqNo = seqNo;
      request.updatedAt = timestamp;
      const event = {
        seqNo,
        type,
        requestId,
        timestamp,
        payload: eventPayload,
      };
      request.events.push(event);
      request.events = compactRequestEvents(request.events);
      if (type === "completed") {
        request.status = "completed";
      } else if (type === "failed") {
        request.status = "failed";
      } else if (
        request.status !== "failed" &&
        request.status !== "completed"
      ) {
        request.status = "streaming";
      }
      session.updatedAt = timestamp;

      await saveSessionFile(this.sessionsDir, session, undefined, "request-only");
      return session;
    });
  }

  async deleteMessage(
    sessionId: string,
    messageId: string,
  ): Promise<SessionRecord | null> {
    const result = await this.deleteMessageWithStats(sessionId, messageId);
    if (!result?.deleted) {
      return this.getSessionById(sessionId);
    }
    return this.getSessionById(sessionId);
  }

  async deleteMessageWithStats(
    sessionId: string,
    messageId: string,
  ): Promise<SessionMessageDeleteResult | null> {
    assertValidSessionId(sessionId);
    return this.runSessionMutation(sessionId, async () => {
      const session = await this.getSessionById(sessionId);
      if (!session) {
        return null;
      }

      const targetMessage = session.messages.find((message) =>
        isSameMessageId(message.id, messageId),
      );
      const updatedAt = toIso(this.now);
      if (!targetMessage) {
        return {
          sessionId,
          messageId,
          deleted: false,
          updatedAt: toEpochMs(updatedAt),
        };
      }

      const nextMessages = session.messages.filter(
        (message) => !isSameMessageId(message.id, messageId),
      );
      if (nextMessages.length === session.messages.length) {
        return {
          sessionId,
          messageId,
          deleted: false,
          updatedAt: toEpochMs(updatedAt),
        };
      }

      const requestId = targetMessage.requestId;
      const hadDurableRequests = session.requests?.some(
        (request) => request.lifecycle,
      );
      let deletedRequestId: string | undefined;
      let deletedRequestEvents: number | undefined;
      if (requestId) {
        const requests = session.requests ?? [];
        const request = requests.find((item) => item.requestId === requestId);
        if (request) {
          deletedRequestId = requestId;
          deletedRequestEvents = request.events.length;
          session.requests = requests.filter(
            (item) => item.requestId !== requestId,
          );
        }
        session.contextEntries = (session.contextEntries ?? []).filter(
          (entry) => entry.requestId !== requestId,
        );
      }
      session.messages = nextMessages;
      session.messageCount = nextMessages.length;
      clearSessionMemoryCheckpoints(session);
      if (nextMessages.length === 0) {
        delete session.runtimeModeId;
      }
      session.updatedAt = updatedAt;
      if (hadDurableRequests)
        await saveDurableSessionFile(this.sessionsDir, session);
      else await saveSessionFile(this.sessionsDir, session);
      return {
        sessionId,
        messageId,
        deleted: true,
        updatedAt: toEpochMs(updatedAt),
        ...(deletedRequestId ? { deletedRequestId } : {}),
        ...(typeof deletedRequestEvents === "number"
          ? { deletedRequestEvents }
          : {}),
      };
    });
  }

  private async runSessionMutation<T>(
    sessionId: string,
    mutation: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.sessionMutationQueues.get(sessionId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(async () => {
      const existing = await loadSessionFile(this.sessionsDir, sessionId);
      if (existing) this.automationAccess.assertAccess(sessionId, existing);
      return mutation();
    });
    const queued = current.then(
      () => undefined,
      () => undefined,
    );
    this.sessionMutationQueues.set(sessionId, queued);

    try {
      return await current;
    } finally {
      if (this.sessionMutationQueues.get(sessionId) === queued) {
        this.sessionMutationQueues.delete(sessionId);
      }
    }
  }
}
