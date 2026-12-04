import { isRuntimeIdentifier, readRuntimeEnrollmentIntent, readRuntimeTransportIdentity, validateRuntimeKeyUrl,
  type RuntimeEnrollmentIntent, type RuntimeTransportIdentity } from "./runtime-transport-identity.js";

export type RuntimeBridgeConnection = Readonly<{ runtimeId: string; url: string }> & (
  | Readonly<{ token: string; identity?: never; enrollment?: never }>
  | Readonly<{ token?: never; identity: RuntimeTransportIdentity; enrollment?: RuntimeEnrollmentIntent; notificationJournalId?: string }>
);

export function sameRuntimeBridgeConnection(a: RuntimeBridgeConnection | undefined, b: RuntimeBridgeConnection): boolean {
  if (!a || a.runtimeId !== b.runtimeId || a.url !== b.url) return false;
  if (!a.identity && !b.identity) return a.token === b.token;
  if (!a.identity || !b.identity) return false;
  if (a.notificationJournalId !== b.notificationJournalId) return false;
  if (a.identity.keyId !== b.identity.keyId || a.identity.publicKey !== b.identity.publicKey || a.identity.privateKey !== b.identity.privateKey) return false;
  return a.enrollment?.invitationId === b.enrollment?.invitationId &&
    a.enrollment?.invitationCode === b.enrollment?.invitationCode && a.enrollment?.expiresAt === b.enrollment?.expiresAt;
}

/** Local IPC receives transport credentials from the caller that explicitly enables the bridge. */
export function validateRuntimeBridgeConnection(value: unknown, runtimeId: string): RuntimeBridgeConnection {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("runtime_bridge_connection_invalid");
  const fields = value as Record<string, unknown>;
  if (!isRuntimeIdentifier(fields.runtimeId) || fields.runtimeId !== runtimeId) throw new Error("runtime_bridge_connection_invalid");
  if (Object.hasOwn(fields, "identity")) {
    if (Object.hasOwn(fields, "token")) throw new Error("runtime_bridge_connection_invalid");
    const identity = readRuntimeTransportIdentity(fields.identity);
    const enrollment = Object.hasOwn(fields, "enrollment") ? readRuntimeEnrollmentIntent(fields.enrollment) : undefined;
    const notificationJournalId = fields.notificationJournalId;
    if (notificationJournalId !== undefined && (typeof notificationJournalId !== "string" || !/^[a-f0-9]{64}$/.test(notificationJournalId)))
      throw new Error("runtime_bridge_connection_invalid");
    return { runtimeId, url: validateRuntimeKeyUrl(fields.url), identity, ...(enrollment && { enrollment }),
      ...(typeof notificationJournalId === "string" && { notificationJournalId }) };
  }
  if (Object.hasOwn(fields, "enrollment")) throw new Error("runtime_bridge_connection_invalid");
  if (typeof fields.url !== "string" || fields.url.length > 4096 ||
      typeof fields.token !== "string" || !/^[\x21-\x7E]{1,4096}$/.test(fields.token))
    throw new Error("runtime_bridge_connection_invalid");
  const url = URL.canParse(fields.url) ? new URL(fields.url) : undefined;
  if (!url || !["wss:", "ws:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.hash)
    throw new Error("runtime_bridge_connection_invalid");
  return { runtimeId, url: url.href, token: fields.token };
}
