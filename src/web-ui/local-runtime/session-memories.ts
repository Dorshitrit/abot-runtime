import type { ServerResponse } from "node:http";
import type { LongTermMemoryService, SessionMemoryReport } from "../../runtime/long-term-memory/contracts.js";
import type { SessionStore } from "../../runtime/ports.js";
import { sendJson } from "./http.js";

function hasSessionMemoryActivity(report: SessionMemoryReport): boolean {
  if (report.items.length) return true;
  if (report.pendingRequestIds.length) return true;
  if (report.failedRequestIds.length) return true;
  return Boolean(report.deletedRequestIds?.length);
}

export async function sendSessionMemories(
  response: ServerResponse,
  services: {
    sessions: Pick<SessionStore, "getSessionSnapshot">;
    longTermMemory: Pick<LongTermMemoryService, "getSessionMemoryReport">;
  },
  sessionId: string,
): Promise<void> {
  response.setHeader("cache-control", "private, no-store");
  try {
    const report = await services.longTermMemory.getSessionMemoryReport?.(sessionId);
    if (!report) {
      sendJson(response, 503, { ok: false, error: "session_memories_unavailable" });
      return;
    }
    if (!hasSessionMemoryActivity(report)) {
      sendJson(response, 200, { ok: true, items: [], failedRequestIds: [], pending: false });
      return;
    }
    // A reset can keep the same session ID. Only expose writes from replies still in its history.
    const snapshot = await services.sessions.getSessionSnapshot(sessionId, { identitiesOnly: true, includeRequests: false });
    if (!snapshot || snapshot.sessionId !== sessionId) {
      sendJson(response, 404, { ok: false, error: "session_not_found" });
      return;
    }
    const replies = new Set((snapshot.messageIndex ?? snapshot.messages)
      .filter(message => message.role === "assistant" && message.kind !== "tool_approval_request")
      .map(message => message.requestId).filter(Boolean));
    const pending = new Set(report.pendingRequestIds.filter(id => replies.has(id)));
    const visible = (id: string) => replies.has(id) && !pending.has(id);
    const deletedRequestIds = report.deletedRequestIds?.filter(visible);
    sendJson(response, 200, {
      ok: true,
      items: report.items.filter(item => visible(item.requestId)),
      failedRequestIds: report.failedRequestIds.filter(visible),
      ...(deletedRequestIds?.length ? { deletedRequestIds } : {}),
      pending: pending.size > 0,
    });
  } catch {
    sendJson(response, 503, { ok: false, error: "session_memories_unavailable" });
  }
}
