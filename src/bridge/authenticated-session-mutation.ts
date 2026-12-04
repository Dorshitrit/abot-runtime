import type WebSocket from "ws";
import type { SessionStore } from "../runtime/ports.js";
import type { RuntimeAttachmentStore } from "../runtime/attachments/store.js";
import { handleRuntimeReplayBridgeMessage } from "./runtime-replay.js";

const mutations = new Set(["session.delete.request", "session.messages.clear.request", "session.message.delete.request"]);

/** Preserve the remote read-before-delete guard at the trusted owner, not the relay. */
export async function handleAuthenticatedSessionMutation(socket: WebSocket, message: Record<string, unknown>,
  sessions?: SessionStore, attachments?: RuntimeAttachmentStore): Promise<boolean> {
  if (!mutations.has(String(message.type))) return false;
  const sessionId = typeof message.sessionId === "string" ? message.sessionId : "";
  try {
    if (!sessions || !sessionId) throw new Error("session_state_unavailable");
    const snapshot = await sessions.getSessionSnapshot(sessionId, { includeRequests: true });
    if (!snapshot) throw new Error("session_not_found");
    if (!Array.isArray(snapshot.requests) || snapshot.nextCursor !== null) throw new Error("session_state_unavailable");
    for (const request of snapshot.requests) {
      if (request.sessionId !== sessionId) throw new Error("session_state_unavailable");
      if (!["completed", "failed"].includes(request.status)) throw new Error("session_busy");
    }
    await handleRuntimeReplayBridgeMessage(socket, message, { sessionStore: sessions, attachmentStore: attachments });
  } catch (cause) {
    const error = cause instanceof Error && ["session_busy", "session_not_found"].includes(cause.message)
      ? cause.message : "session_state_unavailable";
    socket.send(JSON.stringify({ type: String(message.type).replace(".request", ".response"),
      correlationId: message.correlationId, sessionId, ...(message.messageId !== undefined ? { messageId: message.messageId } : {}),
      ok: false, error }));
  }
  return true;
}
