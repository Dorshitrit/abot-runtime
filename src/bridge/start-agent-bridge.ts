import { createAuthenticatedBridgeTransport } from "./authenticated-transport.js";
import { REMOTE_AUTHORITY_FEATURE } from "./authenticated-command-contract.js";
import { AGENT_NOTIFICATIONS_FEATURE, createAgentNotificationDelivery } from "./agent-notification-delivery.js";
import { createAgentNotificationJournal } from "./agent-notification-journal.js";
import type { AgentNotificationSource } from "../runtime/agents/notification-attention.js";
import WebSocket from "ws";
import { createSocketPairingControl, SOCKET_PAIRING_FEATURE, type SocketPairingInvitation } from "./socket-pairing-control.js";
import { AGENTS_REMOTE_FEATURE, type BridgeAgentsAccess } from "./agents-access.js";
import { openRuntimeConnectionSocket } from "./runtime-socket-authentication.js";
import type { RuntimeEnrollmentIntent, RuntimeTransportIdentity } from "./runtime-transport-identity.js";

import type { RuntimeRequestHandler } from "../runtime/composition.js";
import { traceDebug } from "../runtime/observability/debug-logger.js";
import { normalizeRuntimeId } from "../shared/agent.js";
import { DEFAULT_AGENT_BRIDGE_URL } from "../shared/constants.js";
import { loadDotEnvFile } from "../shared/load-dotenv.js";
import { createBoundBridgeRequestHandler } from "./bound-request-handler.js";
import type {
  EventSinkFactory,
  ModelGatewayClient,
  RuntimeConfig,
  SessionStore,
  ToolRegistry,
} from "../runtime/ports.js";
import type { RuntimeAttachmentStore } from "../runtime/attachments/store.js";
import { loadRuntimeModelCatalog } from "../runtime/model/model-catalog.js";
import { REQUEST_STEERING_FEATURE } from "../runtime/request/request-steering.js";
import { REQUEST_APPROVALS_FEATURE } from "./request-approval-protocol.js";
import { SPARK_CHAT_FEATURE } from "../runtime/spark-chat/contracts.js";

export type AgentBridgeOptions = {
  runtimeConfig?: RuntimeConfig;
  agents?: BridgeAgentsAccess;
  agentNotifications?: AgentNotificationSource;
  subscribeAgentEvents?: (listener: (revision: number) => void) => () => void;
  url?: string;
  token?: string;
  identity?: RuntimeTransportIdentity;
  enrollment?: RuntimeEnrollmentIntent;
  notificationJournalId?: string;
  runtimeId?: string;
  /** Exact, case-sensitive identity from an explicitly imported Socket grant. */
  registrationRuntimeId?: string;
  eventSinkFactory?: EventSinkFactory;
  modelGatewayClient?: ModelGatewayClient;
  sessionStore?: SessionStore;
  attachmentStore?: RuntimeAttachmentStore;
  toolRegistry?: ToolRegistry;
  requestHandler?: RuntimeRequestHandler;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  reconnectJitterRatio?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  statusLogIntervalMs?: number;
  lifecycleTraceEnabled?: boolean;
};

export type AgentBridgeHandle = {
  stop: () => Promise<void>;
  getStatus: () => AgentBridgeConnectionStatus;
  createPhoneInvitation: () => Promise<SocketPairingInvitation>;
};

export type AgentBridgeConnectionStatus = {
  runtimeId: string;
  url: string;
  connectionId: number;
  state: "connecting" | "open" | "closed" | "stopped";
  registered: boolean;
  connectionError?: "socket_connection_rejected" | "socket_connection_unreachable" | "socket_connection_update_required" | "socket_connection_enrollment_unknown";
  reconnectAttempt: number;
  lastOpenAt?: string;
  lastRegisteredAt?: string;
  lastMessageAt?: string;
  lastPongAt?: string;
  nextReconnectAt?: string;
};

const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_RECONNECT_JITTER_RATIO = 0.2;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 90_000;
const DEFAULT_STATUS_LOG_INTERVAL_MS = 0;

function readPositiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

function readNonNegativeNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : fallback;
}

function sanitizeBridgeUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value.replace(/\/\/[^/@]+@/, "//<redacted>@");
  }
}

function toIso(value: number | undefined): string | undefined {
  return value ? new Date(value).toISOString() : undefined;
}

function getReadyStateName(ws: WebSocket | undefined): string {
  switch (ws?.readyState) {
    case WebSocket.CONNECTING:
      return "connecting";
    case WebSocket.OPEN:
      return "open";
    case WebSocket.CLOSING:
      return "closing";
    case WebSocket.CLOSED:
      return "closed";
    default:
      return "none";
  }
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readBooleanEnv(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) {
    return undefined;
  }
  if (normalized === "0" || normalized === "false" || normalized === "off") {
    return false;
  }
  return true;
}

export function startAgentBridge(
  options: AgentBridgeOptions = {},
): AgentBridgeHandle {
  loadDotEnvFile();
  const token = options.identity ? undefined : options.token || process.env.AGENT_BRIDGE_TOKEN;
  if (!options.identity && !token) throw new Error("AGENT_BRIDGE_TOKEN required");

  if (options.registrationRuntimeId !== undefined && (typeof options.registrationRuntimeId !== "string" || !/^[A-Za-z0-9_.:-]{1,128}$/.test(options.registrationRuntimeId)))
    throw new Error("runtime_bridge_connection_invalid");
  const runtimeId = options.registrationRuntimeId ?? normalizeRuntimeId(
    options.runtimeId || options.runtimeConfig?.runtimeId || "",
  );
  const url =
    options.url || process.env.AGENT_BRIDGE_URL || DEFAULT_AGENT_BRIDGE_URL;
  const logUrl = sanitizeBridgeUrl(url);
  const reconnectBaseMs = readPositiveNumber(
    options.reconnectBaseMs,
    DEFAULT_RECONNECT_BASE_MS,
  );
  const reconnectMaxMs = readPositiveNumber(
    options.reconnectMaxMs,
    DEFAULT_RECONNECT_MAX_MS,
  );
  const reconnectJitterRatio = readNonNegativeNumber(
    options.reconnectJitterRatio,
    DEFAULT_RECONNECT_JITTER_RATIO,
  );
  const heartbeatIntervalMs = readPositiveNumber(
    options.heartbeatIntervalMs,
    DEFAULT_HEARTBEAT_INTERVAL_MS,
  );
  const heartbeatTimeoutMs = readPositiveNumber(
    options.heartbeatTimeoutMs,
    DEFAULT_HEARTBEAT_TIMEOUT_MS,
  );
  const statusLogIntervalMs = readNonNegativeNumber(
    options.statusLogIntervalMs,
    DEFAULT_STATUS_LOG_INTERVAL_MS,
  );
  const lifecycleTraceEnabled =
    options.lifecycleTraceEnabled ??
    readBooleanEnv(process.env.AGENT_BRIDGE_TRACE_LIFECYCLE) ??
    false;
  const modelCatalog = options.runtimeConfig
    ? {
        schemaVersion: 1 as const,
        ...loadRuntimeModelCatalog(options.runtimeConfig),
      }
    : undefined;
  const requestHandler =
    options.requestHandler ?? createBoundBridgeRequestHandler(options);

  let ws: WebSocket | undefined;
  let stopped = false;
  let registered = false;
  let connectionError: AgentBridgeConnectionStatus["connectionError"];
  let connectionId = 0;
  let reconnectAttempt = 0;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let statusTimer: NodeJS.Timeout | undefined;
  let nextReconnectAt: number | undefined;
  let lastOpenAt: number | undefined;
  let lastRegisteredAt: number | undefined;
  let lastMessageAt: number | undefined;
  let lastPongAt: number | undefined;
  const agentNotifications = options.agentNotifications && options.runtimeConfig
    ? createAgentNotificationDelivery({ source: options.agentNotifications,
        journal: createAgentNotificationJournal(options.runtimeConfig.paths.runtimeDir,
          [url, runtimeId, options.identity?.keyId ?? token!], Date.now, options.notificationJournalId),
        subscribe: options.subscribeAgentEvents,
        onError: () => console.error("Agent notification delivery needs attention."),
      }) : undefined;
  const features = [REMOTE_AUTHORITY_FEATURE, SOCKET_PAIRING_FEATURE, REQUEST_STEERING_FEATURE,
    ...(options.sessionStore ? ["session_mutation_v1"] : []),
    ...(agentNotifications ? [AGENT_NOTIFICATIONS_FEATURE] : []),
    ...(options.agents ? [AGENTS_REMOTE_FEATURE] : []),
    ...(requestHandler.approvalControls && options.sessionStore ? [REQUEST_APPROVALS_FEATURE] : []),
    ...(requestHandler.sparkChat ? [SPARK_CHAT_FEATURE] : [])];
  const authenticated = createAuthenticatedBridgeTransport({ options, requestHandler, runtimeId, url, features, modelCatalog,
    currentSocket: () => stopped ? undefined : ws });
  const pairingOrigin = new URL(url);
  pairingOrigin.protocol = pairingOrigin.protocol === "wss:" ? "https:" : "http:";
  const socketPairing = createSocketPairingControl({ runtimeId, serverOrigin: pairingOrigin.origin,
    currentSocket: () => stopped ? undefined : ws });
  const unsubscribeAgents = options.subscribeAgentEvents?.(revision => authenticated.changed(revision)) ?? (() => {});

  function getStatus(): AgentBridgeConnectionStatus {
    return {
      runtimeId,
      url: logUrl,
      connectionId,
      state: stopped
        ? "stopped"
        : ws?.readyState === WebSocket.OPEN
          ? "open"
          : ws?.readyState === WebSocket.CONNECTING
            ? "connecting"
            : "closed",
      registered,
      ...(connectionError && { connectionError }),
      reconnectAttempt,
      lastOpenAt: toIso(lastOpenAt),
      lastRegisteredAt: toIso(lastRegisteredAt),
      lastMessageAt: toIso(lastMessageAt),
      lastPongAt: toIso(lastPongAt),
      nextReconnectAt: toIso(nextReconnectAt),
    };
  }

  function trace(event: string, data: Record<string, unknown> = {}): void {
    traceDebug("agent-bridge.client", event, {
      runtimeId,
      url: logUrl,
      connectionId,
      readyState: getReadyStateName(ws),
      registered,
      reconnectAttempt,
      ...data,
    });
  }

  function traceLifecycle(
    event: string,
    data: Record<string, unknown> = {},
  ): void {
    if (!lifecycleTraceEnabled) {
      return;
    }
    trace(event, data);
  }

  function logStatus(reason: string): void {
    if (!lifecycleTraceEnabled && statusLogIntervalMs <= 0) {
      return;
    }
    trace("status.snapshot", {
      reason,
      status: getStatus(),
    });
  }

  function clearReconnectTimer(): void {
    if (!reconnectTimer) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = undefined;
    nextReconnectAt = undefined;
  }

  function clearHeartbeatTimer(): void {
    if (!heartbeatTimer) return;
    clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  function clearStatusTimer(): void {
    if (!statusTimer) return;
    clearInterval(statusTimer);
    statusTimer = undefined;
  }

  function computeReconnectDelayMs(): number {
    const cappedAttempt = Math.min(reconnectAttempt, 10);
    const baseDelay = Math.min(
      reconnectMaxMs,
      reconnectBaseMs * 2 ** cappedAttempt,
    );
    if (reconnectJitterRatio <= 0) {
      return baseDelay;
    }
    const jitter = baseDelay * reconnectJitterRatio * Math.random();
    return Math.round(baseDelay + jitter);
  }

  function scheduleReconnect(reason: string): void {
    if (stopped || reconnectTimer) {
      return;
    }
    const delayMs = computeReconnectDelayMs();
    reconnectAttempt += 1;
    nextReconnectAt = Date.now() + delayMs;
    trace("reconnect.scheduled", {
      reason,
      delayMs,
      nextReconnectAt: toIso(nextReconnectAt),
    });
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      nextReconnectAt = undefined;
      connect("reconnect");
    }, delayMs);
  }

  function sendRegister(
    currentWs: WebSocket,
    currentConnectionId: number,
  ): void {
    const payload = {
      type: "register",
      agentId: runtimeId,
      features,
      ...(modelCatalog ? { modelCatalog } : {}),
    };
    currentWs.send(JSON.stringify(payload), (error) => {
      if (error) {
        trace("register.send_failed", {
          connectionId: currentConnectionId,
          error: error.message,
        });
        currentWs.terminate();
        return;
      }
      traceLifecycle("register.sent", {
        connectionId: currentConnectionId,
        modelCatalogSchemaVersion: modelCatalog?.schemaVersion,
        modelProfileCount: modelCatalog?.profiles.length ?? 0,
        defaultModelProfileId: modelCatalog?.defaultProfileId,
        features,
      });
    });
  }

  async function handleMessage(
    currentWs: WebSocket,
    currentConnectionId: number,
    raw: WebSocket.RawData,
  ): Promise<void> {
    if (stopped || ws !== currentWs) return;
    lastMessageAt = Date.now();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString());
    } catch (error) {
      trace("message.invalid_json", {
        connectionId: currentConnectionId,
        error: getErrorMessage(error),
        rawLength: raw.toString().length,
      });
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      trace("message.invalid_shape", { connectionId: currentConnectionId });
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const messageType = typeof msg.type === "string" ? msg.type : "";

    if (messageType === "registered") {
      if (msg.ok === false || (options.registrationRuntimeId !== undefined && (msg.ok !== true || msg.agentId !== runtimeId))) {
        connectionError = "socket_connection_rejected";
        currentWs.close();
        return;
      }
      connectionError = undefined;
      registered = true;
      reconnectAttempt = 0;
      lastRegisteredAt = Date.now();
      traceLifecycle("registered", { connectionId: currentConnectionId });
      logStatus("registered");
      agentNotifications?.registered(currentWs, msg);
      socketPairing.registered(currentWs, msg);
      return;
    }

    // Notification delivery receipts are transport bookkeeping, never execution authority.
    if (agentNotifications?.receive(currentWs, msg)) return;
    if (socketPairing.receive(currentWs, msg)) return;
    await authenticated.receive(currentWs, currentConnectionId, msg);
  }

  function startHeartbeat(
    currentWs: WebSocket,
    currentConnectionId: number,
  ): void {
    clearHeartbeatTimer();
    heartbeatTimer = setInterval(() => {
      if (stopped || ws !== currentWs) {
        clearHeartbeatTimer();
        return;
      }
      if (currentWs.readyState !== WebSocket.OPEN) {
        return;
      }
      const now = Date.now();
      const pongAgeMs = lastPongAt ? now - lastPongAt : undefined;
      if (pongAgeMs !== undefined && pongAgeMs > heartbeatTimeoutMs) {
        trace("heartbeat.timeout", {
          connectionId: currentConnectionId,
          pongAgeMs,
          heartbeatTimeoutMs,
        });
        currentWs.terminate();
        return;
      }
      try {
        currentWs.ping();
      } catch (error) {
        trace("heartbeat.ping_failed", {
          connectionId: currentConnectionId,
          error: getErrorMessage(error),
        });
        currentWs.terminate();
      }
    }, heartbeatIntervalMs);
  }

  function connect(reason: string): void {
    if (stopped) {
      return;
    }

    clearReconnectTimer();
    registered = false;
    connectionId += 1;
    const currentConnectionId = connectionId;
    traceLifecycle("connect.start", { reason });

    const { socket: currentWs, authenticated: authentication } = openRuntimeConnectionSocket(options.identity ?
      { runtimeId, url, identity: options.identity, ...(options.enrollment && { enrollment: options.enrollment }) } :
      { runtimeId, url, token: token! });
    ws = currentWs;
    let transportAuthenticated = !options.identity;
    void authentication.then(() => {
      transportAuthenticated = true;
      if (options.identity && ws === currentWs && !stopped) sendRegister(currentWs, currentConnectionId);
    }).catch((error: Error) => {
      if (ws !== currentWs || stopped) return;
      connectionError = error.message === "socket_connection_update_required" ? error.message : "socket_connection_rejected";
    });

    currentWs.on("open", () => {
      if (ws !== currentWs || stopped) {
        currentWs.close();
        return;
      }
      lastOpenAt = Date.now();
      lastPongAt = lastOpenAt;
      traceLifecycle("socket.open", { connectionId: currentConnectionId });
      logStatus("open");
      if (!options.identity) sendRegister(currentWs, currentConnectionId);
      startHeartbeat(currentWs, currentConnectionId);
    });

    currentWs.on("pong", () => {
      if (ws !== currentWs) {
        return;
      }
      lastPongAt = Date.now();
    });

    currentWs.on("message", (raw) => {
      if (!transportAuthenticated) return;
      void handleMessage(currentWs, currentConnectionId, raw);
    });

    currentWs.on("error", (error) => {
      if (ws === currentWs && !stopped) connectionError = /^Unexpected server response: (401|403)$/.test(error.message)
        ? "socket_connection_rejected" : "socket_connection_unreachable";
      trace("socket.error", {
        connectionId: currentConnectionId,
        error: error.message,
      });
    });

    currentWs.on("close", (code, reasonBuffer) => {
      socketPairing.disconnect(currentWs);
      agentNotifications?.disconnect(currentWs);
      if (ws !== currentWs) {
        return;
      }
      authenticated.disconnect(currentConnectionId);
      clearHeartbeatTimer();
      registered = false;
      if (!stopped && code === 1008) connectionError = "socket_connection_rejected";
      const closeData = {
        connectionId: currentConnectionId,
        code,
        reason: reasonBuffer.toString(),
        stopped,
      };
      if (stopped) {
        traceLifecycle("socket.close", closeData);
      } else {
        trace("socket.close", closeData);
      }
      logStatus(stopped ? "stopped" : "closed");
      if (!stopped) {
        scheduleReconnect("socket_closed");
      }
    });
  }

  if (statusLogIntervalMs > 0) {
    statusTimer = setInterval(() => logStatus("periodic"), statusLogIntervalMs);
  }

  connect("initial");

  return {
    getStatus,
    createPhoneInvitation: socketPairing.create,
    stop: async () => {
      stopped = true;
      socketPairing.disconnect();
      unsubscribeAgents();
      await agentNotifications?.stop();
      authenticated.stop(connectionId);
      clearReconnectTimer();
      clearHeartbeatTimer();
      clearStatusTimer();
      traceLifecycle("stop.requested");
      const currentWs = ws;
      if (
        !currentWs ||
        currentWs.readyState === WebSocket.CLOSED ||
        currentWs.readyState === WebSocket.CLOSING
      ) {
        return;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          currentWs.terminate();
          resolve();
        }, 1_000);
        currentWs.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        currentWs.close();
      });
    },
  };
}
