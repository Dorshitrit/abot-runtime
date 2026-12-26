import type { IncomingMessage, ServerResponse } from "node:http";
import { isToolPermissionMode } from "../../capabilities/tool-permission-mode.js";
import { sessionToolPermissionMode } from "../../sessions/tool-permission-mode.js";
import { isAutomationSessionLockedError } from "../../sessions/automation-session-origin.js";
import { SPARK_SESSION_ID } from "../../sessions/spark-session.js";
import type { JsonObject, RuntimeEnvironment } from "./contracts.js";
import { acceptConfigMutationRequest } from "./config-mutation-request.js";
import { sendJson } from "./http.js";
import type { WorkspaceChangeNotifier } from "./workspace-notifications.js";

export async function handleSessionPermission(
  input: {
    request?: IncomingMessage;
    pendingSessionCreation?(sessionId: string): Promise<void> | undefined;
    response: ServerResponse;
    method: string;
    environment: RuntimeEnvironment;
    environmentId: string;
    body: JsonObject | null;
  },
  sessionId: string,
  notify?: WorkspaceChangeNotifier,
): Promise<boolean> {
  const { method, request, response, environment, body } = input;
  if (method !== "GET" && method !== "POST") return false;
  if (method === "POST") {
    if (!request) return false;
    if (!acceptConfigMutationRequest(request, response)) return true;
  }
  const sessions = environment.services.sessions;
  if (sessionId === SPARK_SESSION_ID) {
    sendJson(response, 409, { ok: false, error: "spark_chat_preferences_required" });
    return true;
  }
  try {
    let mode;
    if (method === "POST") {
      if (!isToolPermissionMode(body?.toolPermissionMode)) {
        sendJson(response, 400, { ok: false, error: "invalid_tool_permission_mode" });
        return true;
      }
      if (!sessions.setSessionToolPermissionMode) {
        sendJson(response, 503, { ok: false, error: "session_permissions_unavailable" });
        return true;
      }
      const opening = input.pendingSessionCreation?.(sessionId);
      if (opening) await opening;
      mode = await sessions.setSessionToolPermissionMode(sessionId, body.toolPermissionMode);
      if (mode) notify?.(input.environmentId, ["session-permissions"]);
    } else {
      const snapshot = await sessions.getSessionSnapshot(sessionId, { identitiesOnly: true });
      mode = snapshot && sessionToolPermissionMode(snapshot);
    }
    if (!mode) sendJson(response, 404, { ok: false, error: "session_not_found" });
    else sendJson(response, 200, { ok: true, sessionId, toolPermissionMode: mode });
  } catch (error) {
    if (!isAutomationSessionLockedError(error)) throw error;
    sendJson(response, 409, { ok: false, error: "automation_session_locked" });
  }
  return true;
}
