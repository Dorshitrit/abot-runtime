import type { AgentBridgeConnectionStatus } from "../../bridge/start-agent-bridge.js";
import { createRemoteAuthority } from "../../bridge/remote-authority/index.js";
import { sameRuntimeBridgeConnection, validateRuntimeBridgeConnection, type RuntimeBridgeConnection } from "../../bridge/runtime-connection.js";
import type { RuntimeConfig } from "../ports.js";
import { parseSocketConnectionBundle, socketConnectionPreview, socketRegistrationId } from "./bundle.js";
import type { SocketConnectionChange, SocketConnectionImport, SocketConnectionManagement, SocketConnectionStatus } from "./contracts.js";
import { createSocketConnectionStore, type ManagedConnection } from "./store.js";
import { createUnifiedPhoneInvitation } from "./phone-pairing.js";
import type { SocketPairingInvitation } from "../../bridge/socket-pairing-control.js";
import { probeRuntimeConnection, type RuntimeKeyConnection } from "../../bridge/runtime-socket-authentication.js";
import { isRuntimeEnrollmentBundle, readRuntimeEnrollmentBundle } from "./enrollment-bundle.js";
import { completedRuntimeEnrollment, hasSameSocketBinding, prepareRuntimeEnrollment } from "./enrollment-state.js";

export type SocketConnectionTransport = {
  start(connection: RuntimeBridgeConnection, preserveIdentity: boolean): void;
  pause(): Promise<void>;
  stop(): Promise<void>;
  getStatus(): AgentBridgeConnectionStatus | undefined;
  fence(): (() => void) | undefined;
  createPhoneInvitation?(): Promise<SocketPairingInvitation>;
};

const sameConnection = sameRuntimeBridgeConnection;
const invalid = () => new Error("socket_connection_input_invalid");

function connectionState(configured: boolean, paused: boolean, live?: AgentBridgeConnectionStatus): SocketConnectionStatus["state"] {
  if (!configured) return "not_configured";
  if (paused) return "paused";
  if (!live) return "offline";
  if (live.registered) return "connected";
  if (live.connectionError === "socket_connection_rejected") return "offline";
  if (live.reconnectAttempt > 0 || live.nextReconnectAt) return "reconnecting";
  return "connecting";
}

export function createSocketConnectionService(config: RuntimeConfig, transport?: SocketConnectionTransport, initialLegacy?: RuntimeBridgeConnection,
  enrollmentProbe: (connection: RuntimeKeyConnection) => Promise<void> = probeRuntimeConnection) {
  const store = createSocketConnectionStore(config);
  const phoneAuthority = createRemoteAuthority(config);
  let legacy = initialLegacy;
  let active: RuntimeBridgeConnection | undefined;
  let activeExact = false;
  let releaseClaim: (() => Promise<void>) | undefined;
  let diagnostic: string | null = null;
  let closed = false;
  let tail = Promise.resolve();
  let shutdown: Promise<void> | undefined;

  function serialize<T>(operation: () => Promise<T>) {
    const result = tail.then(() => {
      if (closed) throw new Error("local_runtime_owner_stopped");
      return operation();
    });
    tail = result.then(() => {}, () => {});
    return result;
  }
  function recordConnectionFailure(error: unknown): Error {
    diagnostic = error instanceof Error && /^socket_connection_[a-z_]{1,64}$/.test(error.message) ?
      error.message : "socket_connection_activation_failed";
    return new Error(diagnostic);
  }
  async function release() {
    if (releaseClaim) { await releaseClaim(); releaseClaim = undefined; }
  }
  async function withdraw() {
    active = undefined;
    await transport?.pause();
    await release();
  }
  async function completeEnrollment(record: ManagedConnection): Promise<ManagedConnection> {
    const connection = record.connection;
    if (!record.enabled || !connection?.identity || !connection.enrollment) return record;
    await store.ensureLegacyBarrier();
    await withdraw();
    if (closed) throw new Error("local_runtime_owner_stopped");
    releaseClaim = await store.claim(connection);
    try {
      if (closed) throw new Error("local_runtime_owner_stopped");
      await enrollmentProbe(connection as RuntimeKeyConnection);
      if (closed) throw new Error("local_runtime_owner_stopped");
      return await store.change(record.revision, () => ({ enabled: true, format: "bundle",
        connection: completedRuntimeEnrollment(connection as RuntimeKeyConnection) }));
    } finally { await release(); }
  }
  async function apply(record?: ManagedConnection) {
    if (record?.version === 2) await store.ensureLegacyBarrier();
    if (record?.enabled && record.connection?.enrollment) record = await completeEnrollment(record);
    const selected = record ? record.connection : legacy;
    const connection = record?.enabled === false ? null : selected;
    const exact = record?.format === "bundle";
    diagnostic = null;
    if (!transport) return;
    if (connection && sameConnection(active, connection) && exact === activeExact) return;
    await withdraw();
    if (!connection || closed) return;
    try {
      const wireIdentity = socketRegistrationId(connection, exact);
      releaseClaim = await store.claim({ ...connection, runtimeId: wireIdentity });
      if (closed) { await release(); return; }
      transport.start(connection, exact);
      active = connection;
      activeExact = exact;
    } catch (error) {
      await release();
      diagnostic = error instanceof Error && error.message === "socket_connection_binding_in_use" ?
        error.message : "socket_connection_activation_failed";
      throw new Error(diagnostic);
    }
  }

  function statusFor(record?: ManagedConnection): SocketConnectionStatus {
    const connection = record ? record.connection : legacy;
    const live = active && transport?.getStatus();
    const state = connectionState(Boolean(connection), record?.enabled === false, live);
    let source: SocketConnectionStatus["source"] = null;
    if (connection) source = record ? "managed" : "legacy";
    return { localEnvironmentId: config.runtimeId, revision: record?.revision ?? 0,
      remoteRuntimeId: connection ? socketRegistrationId(connection, record?.format === "bundle") : null, serverOrigin: connection ? new URL(connection.url).origin : null,
      source, state,
      lastRegisteredAt: live?.lastRegisteredAt ?? null, nextRetryAt: live?.nextReconnectAt ?? null, error: diagnostic ?? live?.connectionError ?? null };
  }
  async function change(input: SocketConnectionChange, build: (record?: ManagedConnection) => Pick<ManagedConnection, "enabled" | "connection" | "format">) {
    if (!input || !Number.isSafeInteger(input.expectedRevision)) throw invalid();
    let releaseFence: (() => void) | undefined;
    try {
    const record = await store.change(input.expectedRevision, previous => {
        const next = build(previous);
        if (active && (!next.enabled || !next.connection || activeExact !== (next.format === "bundle") || !sameConnection(active, next.connection)))
          releaseFence = transport?.fence();
        return next;
      });
      // A committed intent remains retryable after transport failure; credentials never leave this boundary.
      await apply(record).catch(recordConnectionFailure);
      return statusFor(await store.read());
    } finally { releaseFence?.(); }
  }
  function configured(record?: ManagedConnection) {
    const connection = record ? record.connection : legacy;
    if (!connection) throw new Error("socket_connection_not_configured");
    return connection;
  }
  const management: SocketConnectionManagement = {
    status: () => serialize(async () => statusFor(await store.read())),
    preview: async bundle => {
      if (!isRuntimeEnrollmentBundle(bundle)) return socketConnectionPreview(config.runtimeId, parseSocketConnectionBundle(bundle));
      const invitation = readRuntimeEnrollmentBundle(bundle);
      return { localEnvironmentId: config.runtimeId, remoteRuntimeId: invitation.runtimeId,
        serverOrigin: new URL(invitation.agentBridgeUrl).origin, bindingConfirmationRequired: invitation.runtimeId !== config.runtimeId };
    },
    import: input => serialize(async () => {
      if (!input || (input.confirmBinding !== undefined && typeof input.confirmBinding !== "boolean")) throw invalid();
      const invitation = isRuntimeEnrollmentBundle(input.bundle) ? readRuntimeEnrollmentBundle(input.bundle) : undefined;
      const connection = invitation ? undefined : parseSocketConnectionBundle(input.bundle);
      if ((invitation?.runtimeId ?? connection!.runtimeId) !== config.runtimeId && input.confirmBinding !== true)
        throw new Error("socket_connection_binding_confirmation_required");
      return change(input, previous => {
        const priorConnection = previous ? previous.connection : legacy;
        if (invitation) {
          const priorBinding = priorConnection ? { ...priorConnection, runtimeId: socketRegistrationId(priorConnection, previous?.format === "bundle") } : undefined;
          return { connection: prepareRuntimeEnrollment(invitation, priorBinding), enabled: true, format: "bundle" };
        }
        if (priorConnection?.identity && hasSameSocketBinding(priorConnection, connection!)) throw new Error("socket_connection_downgrade_rejected");
        return { connection: connection!, enabled: true, format: "bundle" };
      });
    }),
    pause: input => serialize(() => change(input, record => ({ connection: configured(record), enabled: false, format: record?.format ?? "legacy" }))),
    resume: input => serialize(() => change(input, record => ({ connection: configured(record), enabled: true, format: record?.format ?? "legacy" }))),
    forget: input => serialize(() => change(input, () => ({ connection: null, enabled: false, format: "bundle" }))),
    phoneAuthorityStatus: () => serialize(() => phoneAuthority.status()),
    createPhoneInvitation: input => serialize(async () => {
      if (!input || !Number.isSafeInteger(input.expectedRevision)) throw invalid();
      const record = await store.read();
      const connection = configured(record);
      const origin = new URL(connection.url);
      origin.protocol = origin.protocol === "wss:" ? "https:" : "http:";
      const connectionId = transport?.getStatus()?.connectionId;
      return createUnifiedPhoneInvitation({ authority: phoneAuthority, expectedRevision: input.expectedRevision,
        binding: { runtimeId: socketRegistrationId(connection, record?.format === "bundle"), serverOrigin: origin.origin },
        mint: () => transport?.createPhoneInvitation?.() ?? Promise.reject(new Error("socket_pairing_unavailable")),
        isCurrentConnection: () => {
          if (closed || !active || !sameConnection(active, connection)) return false;
          const live = transport?.getStatus();
          return live?.connectionId === connectionId && live?.state === "open" && live.registered;
        },
      });
    }),
    revokePhoneAuthority: input => serialize(() => {
      if (!input || !Number.isSafeInteger(input.expectedRevision)) throw invalid();
      return phoneAuthority.revoke(input.expectedRevision);
    }),
  };

  return {
    management,
    recover: () => serialize(async () => {
      try { await apply(await store.read()); }
      catch (error) { throw recordConnectionFailure(error); }
    }),
    startLegacy: (value: unknown) => serialize(async () => {
      const requested = validateRuntimeBridgeConnection(value, config.runtimeId);
      const record = await store.read();
      if (record) { await apply(record); return; }
      if (active && !sameConnection(active, requested)) throw new Error("runtime_bridge_connection_conflict");
      legacy = requested;
      await apply();
    }),
    call(method: string, args: readonly unknown[]): Promise<unknown> {
      if (method === "socketConnection.status" && args.length === 0) return management.status();
      if (method === "socketConnection.phoneAuthorityStatus" && args.length === 0) return management.phoneAuthorityStatus();
      if (args.length !== 1) return Promise.reject(invalid());
      switch (method) {
        case "socketConnection.preview": return management.preview(args[0]);
        case "socketConnection.import": return management.import(args[0] as SocketConnectionImport);
        case "socketConnection.pause": return management.pause(args[0] as SocketConnectionChange);
        case "socketConnection.resume": return management.resume(args[0] as SocketConnectionChange);
        case "socketConnection.forget": return management.forget(args[0] as SocketConnectionChange);
        case "socketConnection.createPhoneInvitation": return management.createPhoneInvitation(args[0] as SocketConnectionChange);
        case "socketConnection.revokePhoneAuthority": return management.revokePhoneAuthority(args[0] as SocketConnectionChange);
        default: return Promise.reject(invalid());
      }
    },
    stop(): Promise<void> {
      if (shutdown) return shutdown;
      closed = true;
      active = undefined;
      const stopping = transport?.stop();
      shutdown = Promise.all([tail, stopping]).then(() => release());
      return shutdown;
    },
  };
}
