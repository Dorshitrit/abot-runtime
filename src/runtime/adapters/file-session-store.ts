import { createSessionHistorySource } from "../../sessions/search/source.js";
import { SessionService } from "../../sessions/session-service.js";
import type { SessionRecord } from "../../sessions/types.js";
import type { SessionStore } from "../ports.js";

export type FileSessionStoreOptions = {
  sessionsDir?: string;
  now?: () => Date;
  createMessageId?: (session: SessionRecord) => string;
};

export function createFileSessionStore(
  options: FileSessionStoreOptions = {},
): SessionStore {
  const service = new SessionService(options);
  return {
    ...(options.sessionsDir ? { sessionHistory: createSessionHistorySource(options.sessionsDir) } : {}),
    requestLifecycle: service.requestLifecycle,
    assertInteractiveSession: service.assertInteractiveSession.bind(service),
    createAutomationSession: service.createAutomationSession.bind(service),
    runAsAutomationSession: service.runAsAutomationSession.bind(service),
    releaseAutomationSession: service.releaseAutomationSession.bind(service),
    reconcileAutomationSessions: service.reconcileAutomationSessions.bind(service),
    createAssistantConversation:
      service.createAssistantConversation.bind(service),
    appendAssistantInitiative: service.appendAssistantInitiative.bind(service),
    getOrCreateSession: service.getOrCreateSession.bind(service),
    getAllSessions: service.getAllSessions.bind(service),
    listSessions: service.listSessions.bind(service),
    getSessionById: service.getSessionById.bind(service),
    getSessionSnapshot: service.getSessionSnapshot.bind(service),
    getRequestReplayById: service.getRequestReplayById.bind(service),
    updateSessionTitle: service.updateSessionTitle.bind(service),
    setSessionToolPermissionMode: service.setSessionToolPermissionMode.bind(service),
    updateSessionRuntimeMode: service.updateSessionRuntimeMode.bind(service),
    appendMessage: service.appendMessage.bind(service),
    appendContextEntry: service.appendContextEntry.bind(service),
    upsertArtifactPaths: service.upsertArtifactPaths.bind(service),
    startRequestStream: service.startRequestStream.bind(service),
    appendRequestEvent: service.appendRequestEvent.bind(service),
    compareAndSwapSessionMemoryCheckpoint:
      service.compareAndSwapSessionMemoryCheckpoint.bind(service),
    deleteSession: service.deleteSession.bind(service),
    deleteSessionWithStats: service.deleteSessionWithStats.bind(service),
    purgeDeletedSessionSidecars: service.purgeDeletedSessionSidecars.bind(service),
    resetSession: service.resetSession.bind(service),
    clearSessionMessages: service.clearSessionMessages.bind(service),
    deleteMessage: service.deleteMessage.bind(service),
    deleteMessageWithStats: service.deleteMessageWithStats.bind(service),
  };
}
