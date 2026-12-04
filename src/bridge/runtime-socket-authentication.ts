import WebSocket from "ws";
import type { RuntimeBridgeConnection } from "./runtime-connection.js";
import { decodeRuntimeAuthBytes, hasExactRuntimeFields, runtimeTransportServerOrigin, signRuntimeTransportChallenge } from "./runtime-transport-identity.js";

export type RuntimeKeyConnection = RuntimeBridgeConnection & { identity: NonNullable<RuntimeBridgeConnection["identity"]> };
const authenticationTimeoutMs = 10_000;
const rejected = () => new Error("socket_connection_rejected");

export function runtimeConnectionAuthorization(connection: RuntimeBridgeConnection): string {
  if (!connection.identity) return "Bearer " + connection.token;
  const { runtimeId, identity, enrollment } = connection;
  const value = enrollment ? { v: 1, runtimeId, invitationId: enrollment.invitationId,
    invitationCode: enrollment.invitationCode, publicKey: identity.publicKey, keyId: identity.keyId } :
    { v: 1, runtimeId, keyId: identity.keyId };
  return (enrollment ? "RuntimeEnrollment " : "RuntimeKey ") + Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function proofForChallenge(value: Record<string, unknown>, connection: RuntimeKeyConnection) {
  if (!hasExactRuntimeFields(value, ["type", "v", "runtimeId", "keyId", "mode", "invitationId", "serverOrigin", "challenge", "expiresAt"])) throw rejected();
  const { identity, enrollment } = connection;
  const mode = enrollment ? "enroll" : "key";
  const invitationId = enrollment?.invitationId ?? null;
  const serverOrigin = runtimeTransportServerOrigin(connection.url);
  if (value.type !== "runtime.auth.challenge" || value.v !== 1 || value.runtimeId !== connection.runtimeId) throw rejected();
  if (value.keyId !== identity.keyId || value.mode !== mode || value.invitationId !== invitationId) throw rejected();
  if (value.serverOrigin !== serverOrigin) throw rejected();
  decodeRuntimeAuthBytes(value.challenge, 32);
  // The server owns expiry. Our local deadline bounds the exchange without requiring synchronized clocks.
  if (!Number.isSafeInteger(value.expiresAt) || (value.expiresAt as number) <= 0) throw rejected();
  const fields = ["abot.runtime.auth.v1", serverOrigin, "/agent-bridge", connection.runtimeId,
    identity.keyId, mode, invitationId, value.challenge, value.expiresAt];
  return { type: "runtime.auth.proof", v: 1, signature: signRuntimeTransportChallenge(identity.privateKey, fields) };
}

function acceptsAuthenticationReceipt(value: Record<string, unknown>, connection: RuntimeKeyConnection): boolean {
  if (!hasExactRuntimeFields(value, ["type", "v", "runtimeId", "keyId"])) return false;
  return value.type === "runtime.auth.ok" && value.v === 1 && value.runtimeId === connection.runtimeId && value.keyId === connection.identity.keyId;
}

function authenticateRuntimeSocket(socket: WebSocket, connection: RuntimeKeyConnection): Promise<void> {
  return new Promise((resolve, reject) => {
    let challenged = false;
    let completed = false;
    const timer = setTimeout(() => finish(new Error("socket_connection_enrollment_unknown")), authenticationTimeoutMs);
    function finish(error?: Error) {
      if (completed) return;
      completed = true;
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
      socket.off("error", onError);
      socket.off("unexpected-response", onUnexpectedResponse);
      if (!error) { resolve(); return; }
      reject(error);
      socket.terminate();
    }
    function onMessage(raw: WebSocket.RawData) {
      try {
        if (Buffer.byteLength(raw.toString()) > 4096) throw rejected();
        const value = JSON.parse(raw.toString()) as unknown;
        if (!value || typeof value !== "object" || Array.isArray(value)) throw rejected();
        const row = value as Record<string, unknown>;
        if (row.type === "runtime.auth.error") throw rejected();
        if (challenged) {
          if (!acceptsAuthenticationReceipt(row, connection)) throw rejected();
          finish();
          return;
        }
        const proof = proofForChallenge(row, connection);
        challenged = true;
        socket.send(JSON.stringify(proof), error => { if (error) finish(new Error("socket_connection_enrollment_unknown")); });
      } catch { finish(rejected()); }
    }
    function onClose(code: number) { finish(code === 1008 ? rejected() : new Error("socket_connection_enrollment_unknown")); }
    function onError() { finish(new Error("socket_connection_unreachable")); }
    function onUnexpectedResponse(request: import("node:http").ClientRequest, response: import("node:http").IncomingMessage) {
      response.resume();
      const marker = response.headers["abot-runtime-auth"];
      const code = marker === "key-v1" ? "socket_connection_rejected" : "socket_connection_update_required";
      request.destroy();
      finish(new Error(code));
    }
    socket.on("message", onMessage);
    socket.once("close", onClose);
    socket.once("error", onError);
    socket.once("unexpected-response", onUnexpectedResponse);
  });
}

export function openRuntimeConnectionSocket(connection: RuntimeBridgeConnection) {
  const socket = new WebSocket(connection.url, { maxPayload: 16 * 1024 * 1024,
    headers: { Authorization: runtimeConnectionAuthorization(connection) }, followRedirects: false });
  const authenticated = connection.identity ? authenticateRuntimeSocket(socket, connection as RuntimeKeyConnection) :
    Promise.resolve();
  return { socket, authenticated };
}

/** An enrollment probe authenticates the transport only; it never registers or starts a Runtime. */
export async function probeRuntimeConnection(connection: RuntimeKeyConnection): Promise<void> {
  const { socket, authenticated } = openRuntimeConnectionSocket(connection);
  // Terminating an opening websocket can emit a later error after the handshake has settled.
  socket.on("error", () => {});
  try { await authenticated; }
  finally {
    if (socket.readyState !== WebSocket.CLOSED) await new Promise<void>(resolve => {
      const timer = setTimeout(() => { socket.terminate(); resolve(); }, 1_000);
      socket.once("close", () => { clearTimeout(timer); resolve(); });
      if (socket.readyState === WebSocket.OPEN) socket.close(1000);
      else socket.terminate();
    });
  }
}
