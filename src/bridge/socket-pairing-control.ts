import { randomUUID } from "node:crypto";
import type WebSocket from "ws";

export const SOCKET_PAIRING_FEATURE = "socket_pairing_v1";
export type SocketPairingInvitation = Readonly<{
  type: "abot-pairing"; version: 1; serverUrl: string; pairingId: string; code: string; expiresAt: number;
}>;
type Binding = Readonly<{ runtimeId: string; serverOrigin: string }>;
type Pending = { id: string; socket: WebSocket; timer: NodeJS.Timeout;
  resolve(value: SocketPairingInvitation): void; reject(error: Error): void };

function failure(code: string): Error { return new Error(`socket_pairing_${code}`); }

/** Relay output is untrusted. Only the configured origin may receive the weak redemption code. */
export function readSocketPairingInvitation(value: unknown, serverOrigin: string, now = Date.now()): SocketPairingInvitation {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw failure("invalid_response");
  const item = value as Record<string, unknown>;
  const fields = ["type", "version", "serverUrl", "pairingId", "code", "expiresAt"];
  if (Object.keys(item).length !== fields.length || Object.keys(item).some(key => !fields.includes(key)))
    throw failure("invalid_response");
  if (item.type !== "abot-pairing" || item.version !== 1 || item.serverUrl !== serverOrigin)
    throw failure("invalid_response");
  const origin = new URL(serverOrigin);
  if (origin.protocol !== "https:" || origin.origin !== serverOrigin || serverOrigin.length > 2048)
    throw failure("secure_connection_required");
  if (typeof item.pairingId !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(item.pairingId) ||
      typeof item.code !== "string" || !/^\d{6}$/.test(item.code) ||
      !Number.isSafeInteger(item.expiresAt) || Number(item.expiresAt) <= now) throw failure("invalid_response");
  return { type: "abot-pairing", version: 1, serverUrl: serverOrigin,
    pairingId: item.pairingId, code: item.code, expiresAt: item.expiresAt as number };
}

/** A bounded transport control request. This owner never receives Runtime enrollment secrets. */
export function createSocketPairingControl(options: Binding & {
  currentSocket(): WebSocket | undefined; timeoutMs?: number; now?: () => number;
}) {
  let registeredSocket: WebSocket | undefined;
  let supported = false;
  let pending: Pending | undefined;
  const now = options.now ?? Date.now;

  function releasePending(): Pending | undefined {
    const previous = pending;
    pending = undefined;
    if (previous) clearTimeout(previous.timer);
    return previous;
  }
  function disconnect(socket?: WebSocket) {
    if (socket && registeredSocket !== socket) return;
    registeredSocket = undefined;
    supported = false;
    releasePending()?.reject(failure("outcome_unknown"));
  }

  return {
    registered(socket: WebSocket, message: Record<string, unknown>) {
      disconnect();
      if (options.currentSocket() !== socket || socket.readyState !== 1) return;
      if (message.ok !== true || message.agentId !== options.runtimeId) return;
      registeredSocket = socket;
      supported = Array.isArray(message.serverFeatures) && message.serverFeatures.includes(SOCKET_PAIRING_FEATURE);
    },
    create(): Promise<SocketPairingInvitation> {
      const socket = options.currentSocket();
      if (!socket || socket !== registeredSocket || socket.readyState !== 1)
        return Promise.reject(failure("unavailable"));
      if (!supported) return Promise.reject(failure("unsupported"));
      if (pending) return Promise.reject(failure("busy"));
      if (!options.serverOrigin.startsWith("https://")) return Promise.reject(failure("secure_connection_required"));
      const id = randomUUID();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => releasePending()?.reject(failure("outcome_unknown")), options.timeoutMs ?? 10_000);
        pending = { id, socket, timer, resolve, reject };
        try {
          socket.send(JSON.stringify({ type: "socket.pairing.create", id }), error => {
            if (error && pending?.id === id) releasePending()?.reject(failure("outcome_unknown"));
          });
        } catch { releasePending()?.reject(failure("outcome_unknown")); }
      });
    },
    receive(socket: WebSocket, message: Record<string, unknown>): boolean {
      if (message.type !== "socket.pairing.created" && message.type !== "socket.pairing.error") return false;
      if (socket !== registeredSocket || socket !== options.currentSocket() || socket.readyState !== 1) return true;
      if (!pending || pending.socket !== socket || message.id !== pending.id) return true;
      const request = releasePending()!;
      if (message.type === "socket.pairing.error") {
        request.reject(failure(message.code === "rate_limited" ? "rate_limited" : "unavailable"));
        return true;
      }
      try {
        const fields = ["type", "id", "runtimeId", "pairing"];
        if (Object.keys(message).length !== fields.length || Object.keys(message).some(key => !fields.includes(key)) ||
            message.runtimeId !== options.runtimeId) throw failure("invalid_response");
        request.resolve(readSocketPairingInvitation(message.pairing, options.serverOrigin, now()));
      } catch { request.reject(failure("invalid_response")); }
      return true;
    },
    disconnect,
  };
}
