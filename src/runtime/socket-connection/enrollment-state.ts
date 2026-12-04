import { createHash } from "node:crypto";
import type { RuntimeBridgeConnection } from "../../bridge/runtime-connection.js";
import { createRuntimeTransportIdentity } from "../../bridge/runtime-transport-identity.js";
import type { RuntimeKeyConnection } from "../../bridge/runtime-socket-authentication.js";
import type { RuntimeEnrollmentBundle } from "./enrollment-bundle.js";

export function hasSameSocketBinding(a: RuntimeBridgeConnection, b: Pick<RuntimeBridgeConnection, "runtimeId" | "url">): boolean {
  return a.runtimeId === b.runtimeId && new URL(a.url).origin === new URL(b.url).origin;
}
function preservedNotificationJournalId(previous: RuntimeBridgeConnection | null | undefined, target: Pick<RuntimeBridgeConnection, "runtimeId" | "url">): string | undefined {
  if (!previous || !hasSameSocketBinding(previous, target)) return undefined;
  if (previous.identity && previous.notificationJournalId) return previous.notificationJournalId;
  return createHash("sha256").update(JSON.stringify([previous.url, previous.runtimeId, previous.identity?.keyId ?? previous.token])).digest("hex");
}
export function prepareRuntimeEnrollment(bundle: RuntimeEnrollmentBundle, previous?: RuntimeBridgeConnection | null): RuntimeKeyConnection {
  const target = { runtimeId: bundle.runtimeId, url: bundle.agentBridgeUrl };
  const identity = previous?.identity && hasSameSocketBinding(previous, target) ? previous.identity : createRuntimeTransportIdentity();
  const notificationJournalId = preservedNotificationJournalId(previous, target);
  return { ...target, identity, ...(notificationJournalId && { notificationJournalId }), enrollment: { invitationId: bundle.invitationId,
    invitationCode: bundle.invitationCode, expiresAt: bundle.expiresAt } };
}
export function completedRuntimeEnrollment(connection: RuntimeKeyConnection): RuntimeKeyConnection {
  return { runtimeId: connection.runtimeId, url: connection.url, identity: connection.identity,
    ...(connection.notificationJournalId && { notificationJournalId: connection.notificationJournalId }) };
}
