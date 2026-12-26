import type { SessionStore } from "../../runtime/ports.js";
import type { LocalRequestExecution } from "./request-execution.js";

export async function readHttpRequestReplay(input: {
  sessions: Pick<SessionStore, "getRequestReplayById">;
  requests: LocalRequestExecution;
  requestId: string;
  afterSeq: number;
  environmentId: string;
  sessionId?: string;
}) {
  const { sessions, requests, requestId, afterSeq, environmentId, sessionId } = input;
  // Admission can precede the first durable request record. Only a live binding
  // makes the caller's session hint authoritative enough to skip other sessions.
  const bound = sessionId !== undefined &&
    requests.activeReplayForSession(requestId, sessionId, environmentId) !== undefined;
  const stored = bound
    ? await sessions.getRequestReplayById(requestId, afterSeq, sessionId, "session")
    : await sessions.getRequestReplayById(requestId, afterSeq, sessionId);
  if (stored) return stored;
  const active = requests.activeReplay(requestId, afterSeq, { environmentId, sessionId });
  if (active || !bound) return active;
  // The handle settled while the first read was in flight.
  return sessions.getRequestReplayById(requestId, afterSeq, sessionId, "session");
}
