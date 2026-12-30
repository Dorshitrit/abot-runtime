import { createAgentRequests } from "./runtime-web-client/agents.js";
import { createRuntimeMaintenanceRequests } from "./runtime-web-client/runtime-maintenance.js";
import { createChatgptAccountRequests } from "./runtime-web-client/chatgpt-accounts.js";
import { createInformationBasketRequests } from "./runtime-web-client/information-basket.js";
import { createSkillRequests } from "./runtime-web-client/skills.js";
import { createTableRequests } from "./runtime-web-client/tables.js";
import { createStepTimeoutRequests } from "./runtime-web-client/step-timeout.js";
import { createModelParameterRequests } from "./runtime-web-client/model-parameters.js";
import { createNotificationRequests } from "./runtime-web-client/notifications.js";
import { createSparkChatRequests } from "./runtime-web-client/spark-chat.js";
import { createProjectRestoreRequests } from "./runtime-web-client/project-restore.js";
import { createProjectChangesRequests } from "./runtime-web-client/project-changes.js";
import { createProjectRequests } from "./runtime-web-client/projects.js";
import { createSystemHostRequests } from "./runtime-web-client/system-host.js";
import { toolPermissionRequestError } from "../lib/tool-permission-mode.js";
import { createSandboxFileRequests } from "./runtime-web-client/sandbox-files.js";
import { createConversationFileRequests } from "./runtime-web-client/conversation-files.js";
import { createConfigurationRequests } from "./runtime-web-client/configuration.js";
import { createScheduleRequests } from "./runtime-web-client/schedules.js";
import { createAutomationRequests } from "./runtime-web-client/automations.js";
import { createLongTermMemoryRequests } from "./runtime-web-client/memory.js";
import { createPassiveLearningRequests } from "./runtime-web-client/learning.js";
import { createToolApprovalRequests } from "./runtime-web-client/tool-approvals.js";

export function parseJsonResponseText(text, context) {
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    const preview = text.trim().replaceAll(/\s+/g, " ").slice(0, 140);
    throw new Error(`${context} returned non-JSON: ${preview || "empty body"}`);
  }
}

export class RuntimeWebClientError extends Error {
  constructor(message, { status, code, payload } = {}) {
    super(message);
    this.name = "RuntimeWebClientError";
    this.status = status;
    this.code = code;
    this.payload = payload;
  }
}

export function createRuntimeWebClient({
  getConfig,
  getEnvironmentId,
  fetchImpl = fetch,
  origin = window.location.origin,
  onMemoryDeleted,
}) {
  const environmentQuery = (environmentId = getEnvironmentId()) =>
    encodeURIComponent(environmentId);
  const resolveApiPath = (path) => {
    const base = getConfig()?.apiBasePath || "/web-api";
    return `${base}${path}`;
  };
  const resolveAgentModePath = (environmentId = getEnvironmentId()) => {
    const url = new URL(
      getConfig()?.agentModePath || "/web-agent-mode",
      origin,
    );
    url.searchParams.set("environment", environmentId);
    return `${url.pathname}${url.search}`;
  };
  const attachmentPath = ({
    environmentId,
    sessionId,
    storageRef,
    id,
    mimeType,
    name,
  }) => {
    const params = new URLSearchParams({
      environment: environmentId,
      sessionId,
      ...(storageRef ? { storageRef } : {}),
      ...(id ? { id } : {}),
      ...(mimeType ? { mimeType } : {}),
      ...(name ? { name } : {}),
    });
    return `/chat/attachments?${params}`;
  };

  async function request(url, context, options = {}) {
    const response = await fetchImpl(url, {
      ...options,
      headers: {
        ...(options.body ? { "content-type": "application/json" } : {}),
        ...(options.headers || {}),
      },
    });
    const data = parseJsonResponseText(await response.text(), context);
    if (!response.ok) {
      throw new RuntimeWebClientError(
        data.message || data.error || `HTTP ${response.status}`,
        {
          status: response.status,
          code: typeof data.error === "string" ? data.error : "",
          payload: data,
        },
      );
    }
    return data;
  }

  const requestApi = (path, options = {}) =>
    request(resolveApiPath(path), path, options);
  const longTermMemoryRequests = createLongTermMemoryRequests({
    requestApi,
    getConfig,
    getEnvironmentId,
    environmentQuery,
    onMemoryDeleted,
  });

  return {
    listRuntimeCommands() { return requestApi("/chat/commands"); },
    getRuntimeStatus(environmentId = getEnvironmentId()) {
      return requestApi(`/runtime/status?environment=${environmentQuery(environmentId)}`);
    },

    getRuntimeLogs(lines = 100, environmentId = getEnvironmentId()) {
      return requestApi(`/runtime/logs?lines=${encodeURIComponent(lines)}&environment=${environmentQuery(environmentId)}`);
    },

    getSystemHealth() {
      return request(getConfig()?.healthPath || "/web-health", "health");
    },

    listModels(environmentId = getEnvironmentId()) {
      return requestApi(
        `/chat/models?environment=${environmentQuery(environmentId)}`,
      );
    },

    getAgentMode(environmentId = getEnvironmentId()) {
      return request(resolveAgentModePath(environmentId), "agent-mode");
    },

    setAgentMode(mode, environmentId = getEnvironmentId()) {
      return request(resolveAgentModePath(environmentId), "agent-mode", {
        method: "POST",
        body: JSON.stringify({ mode, environment: environmentId }),
      });
    },

    attachmentPreviewUrl(input) {
      return resolveApiPath(attachmentPath(input));
    },

    async deleteAttachment(input) {
      await fetchImpl(resolveApiPath(attachmentPath(input)), {
        method: "DELETE",
      });
    },

    async uploadAttachment({ environmentId, sessionId, name, mimeType, file }) {
      const response = await fetchImpl(
        resolveApiPath(attachmentPath({ environmentId, sessionId, name })),
        {
          method: "POST",
          headers: { "content-type": mimeType },
          body: file,
        },
      );
      const data = parseJsonResponseText(
        await response.text(),
        "attachment upload",
      );
      if (!response.ok) {
        throw new Error(
          data.error || data.message || `HTTP ${response.status}`,
        );
      }
      if (!data.attachment) {
        throw new Error("attachment missing from upload response");
      }
      return data.attachment;
    },

    loadWebConfig() {
      return request("/web-config", "Web configuration");
    },

    listSessions(environmentId = getEnvironmentId(), page) {
      if (page && getConfig()?.backend === "runtime") return requestApi(
        `/chat/sessions/page?environment=${environmentQuery(environmentId)}`,
        { method: "POST", body: JSON.stringify(page) },
      );
      return requestApi(
        `/chat/sessions?environment=${environmentQuery(environmentId)}`,
      );
    },

    loadSession(sessionId, environmentId = getEnvironmentId(), page = {}) {
      const query = new URLSearchParams({ environment: environmentId });
      if (getConfig()?.backend === "runtime") {
        query.set("page", "1");
        for (const [key, value] of Object.entries(page)) if (value != null) query.set(key, String(value));
      }
      return requestApi(
        `/chat/sessions/${encodeURIComponent(
          sessionId,
        )}/messages?${query}`,
      );
    },

    getSessionPermission(sessionId, environmentId = getEnvironmentId()) {
      return requestApi(`/chat/sessions/${encodeURIComponent(sessionId)}/permission?environment=${environmentQuery(environmentId)}`);
    },

    setSessionPermission(sessionId, toolPermissionMode, environmentId = getEnvironmentId()) {
      return requestApi(`/chat/sessions/${encodeURIComponent(sessionId)}/permission?environment=${environmentQuery(environmentId)}`,
        { method: "POST", body: JSON.stringify({ toolPermissionMode }) });
    },

    markSessionRead({
      sessionId,
      environmentId = getEnvironmentId(),
      readThroughMessageId = null,
      readThroughRequestId = "",
    }) {
      const numericReadThrough =
        typeof readThroughMessageId === "number" &&
        Number.isFinite(readThroughMessageId)
          ? Math.max(0, Math.floor(readThroughMessageId))
          : null;
      const hasStringReadBoundary =
        typeof readThroughMessageId === "string" &&
        readThroughMessageId.length > 0;
      const messageReadBoundary = hasStringReadBoundary
        ? readThroughMessageId
        : numericReadThrough;
      const requestReadBoundary =
        messageReadBoundary === null
          ? String(readThroughRequestId || "").trim()
          : "";
      const body = {
        readThroughMessageId: messageReadBoundary,
        lastReadMessageId:
          messageReadBoundary === null ? null : String(messageReadBoundary),
      };
      if (requestReadBoundary) body.readThroughRequestId = requestReadBoundary;
      return requestApi(
        `/chat/sessions/${encodeURIComponent(
          sessionId,
        )}/read?environment=${environmentQuery(environmentId)}`,
        { method: "POST", body: JSON.stringify(body) },
      );
    },

    clearSessionMessages(sessionId, environmentId = getEnvironmentId()) {
      return requestApi(
        `/chat/sessions/${encodeURIComponent(
          sessionId,
        )}/messages?environment=${environmentQuery(environmentId)}`,
        { method: "DELETE" },
      );
    },

    deleteSession(sessionId, environmentId = getEnvironmentId()) {
      return requestApi(
        `/chat/sessions/${encodeURIComponent(
          sessionId,
        )}?environment=${environmentQuery(environmentId)}`,
        { method: "DELETE" },
      );
    },

    async fetchRequestEvents({
      requestId,
      sessionId,
      afterSeq = 0,
      environmentId = getEnvironmentId(),
    }) {
      const sessionQuery = sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : "";
      const response = await fetchImpl(
        `${resolveApiPath(
          `/requests/${encodeURIComponent(requestId)}/events`,
        )}?afterSeq=${afterSeq}&environment=${environmentQuery(environmentId)}${sessionQuery}`,
      );
      if (response.status === 204 || response.status === 404) return [];
      const text = await response.text();
      const payload = text ? JSON.parse(text) : {};
      if (!response.ok) {
        throw new Error(
          payload.error || payload.message || `HTTP ${response.status}`,
        );
      }
      return Array.isArray(payload)
        ? payload
        : Array.isArray(payload.events)
          ? payload.events
          : [];
    },

    async stopChatRequest({
      requestId,
      sessionId,
      environmentId = getEnvironmentId(),
      generation,
      waitId,
      revision,
      commandId,
    }) {
      return requestApi("/chat/stop", {
        method: "POST",
        body: JSON.stringify({
          requestId,
          sessionId,
          environment: environmentId,
          ...(waitId ? { generation, waitId, revision, commandId } : {}),
        }),
      });
    },

    async postChatMessage({
      text,
      command,
      attachments,
      environmentId = getEnvironmentId(),
      sessionId,
      agentMode,
      toolPermissionMode,
      initializeSessionPermission,
      modelPreference,
      reasoningPreference,
    }) {
      const permissionError = toolPermissionRequestError(
        toolPermissionMode,
        getConfig(),
      );
      if (permissionError) {
        throw new RuntimeWebClientError(permissionError.message, {
          code: permissionError.code,
        });
      }
      const result = await requestApi("/chat/messages", {
        method: "POST",
        body: JSON.stringify({
          text,
          ...(command ? { command } : {}),
          environment: environmentId,
          sessionId,
          agentMode,
          toolPermissionMode,
          ...(initializeSessionPermission === true ? { initializeSessionPermission } : {}),
          attachments,
          ...(modelPreference ? { modelPreference } : {}),
          ...(reasoningPreference !== undefined ? { reasoningPreference } : {}),
        }),
      });
      const requestId =
        typeof result.requestId === "string" ||
        typeof result.requestId === "number" ||
        typeof result.requestId === "boolean"
          ? String(result.requestId)
          : "";
      if (!requestId) throw new Error("requestId missing from chat response");
      return requestId;
    },

    loadConfigDashboard(
      environmentId = getEnvironmentId(),
      { settled = false } = {},
    ) {
      return requestApi(
        `/runtime/config/dashboard?environment=${environmentQuery(
          environmentId,
        )}${settled ? "&settled=true" : ""}`,
      );
    },

    saveConfigFile({
      environmentId = getEnvironmentId(),
      kind,
      id,
      config,
      expectedRevision,
    }) {
      return requestApi("/runtime/config/dashboard/file", {
        method: "PUT",
        body: JSON.stringify({
          environment: environmentId,
          kind,
          id,
          config,
          expectedRevision,
        }),
      });
    },

    ...createSandboxFileRequests({ requestApi, resolveApiPath, origin, fetchImpl, getConfig }),
    ...createConversationFileRequests({
      requestApi,
      resolveApiPath,
      origin,
      getConfig,
    }),
    ...createRuntimeMaintenanceRequests({ requestApi, environmentQuery, getConfig }),
    ...createConfigurationRequests({ requestApi, environmentQuery, getConfig }),
    ...createChatgptAccountRequests({ requestApi, getConfig }),
    ...createStepTimeoutRequests({ requestApi, getConfig }),
    ...createModelParameterRequests({ requestApi, getConfig, getEnvironmentId }),
    ...createSystemHostRequests({ requestApi, getConfig, getEnvironmentId }),
    ...longTermMemoryRequests,
    ...createPassiveLearningRequests({
      requestApi,
      getEnvironmentId,
      environmentQuery,
    }),
    ...createScheduleRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createAgentRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createAutomationRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createProjectRestoreRequests({ requestApi, getConfig }),
    ...createProjectChangesRequests({ requestApi, getConfig }),
    ...createProjectRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createToolApprovalRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createNotificationRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createSkillRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createTableRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createInformationBasketRequests({ requestApi, getEnvironmentId, getConfig }),
    ...createSparkChatRequests({ requestApi, getEnvironmentId, getConfig }),
  };
}
