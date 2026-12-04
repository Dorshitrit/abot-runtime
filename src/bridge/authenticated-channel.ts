import type WebSocket from "ws";
import type { RuntimeRequestHandler } from "../runtime/composition.js";
import type { AgentBridgeOptions } from "./start-agent-bridge.js";
import { createAuthenticatedRequestSession } from "./authenticated-request-session.js";
import { isRemoteEvent, PHONE_OWNER_MODES, prepareAuthenticatedCommand } from "./authenticated-command-contract.js";
import { publishRequestAdmissionFailure } from "./request-admission-failure.js";
import type { AuthenticatedApprovals } from "./authenticated-approvals.js";
import type { AuthenticatedRequestDelivery } from "./authenticated-request-delivery.js";
import type { BridgeRequestSteeringRegistry } from "./request-steering.js";

type Json = Record<string, unknown>;
type ChannelOptions = {
  options: AgentBridgeOptions;
  requestHandler: RuntimeRequestHandler;
  runtimeId: string;
  features: string[];
  modelCatalog: unknown;
  legacyApprovals: AuthenticatedApprovals;
  requestDelivery: AuthenticatedRequestDelivery;
  requestSteering: BridgeRequestSteeringRegistry;
  isConnected(): boolean;
  transmit(message: Json): Promise<void>;
};

/** A stable socket view preserves owner approval/stream bindings within one authenticated channel. */
export function createAuthenticatedChannel(settings: ChannelOptions) {
  let stopped = false;
  let subscribed = false;
  let tail = Promise.resolve();
  const correlations = new Set<string>();
  const steering = new Map<string, string>();
  const requests = new Map<string, string>();

  function send(message: Json): Promise<void> {
    const next = tail.then(async () => {
      if (stopped || !settings.isConnected()) throw new Error("remote_authority_disconnected");
      await settings.transmit(message);
    });
    tail = next.catch(() => {});
    return next;
  }
  function response(id: string, body: Json) { return send({ type: "relay.response", id, runtimeId: settings.runtimeId, body }); }
  function error(id: string, cause: unknown) {
    const code = cause instanceof Error && /^[a-z][a-z0-9_]{1,100}$/.test(cause.message)
      ? cause.message : "remote_command_failed";
    correlations.delete(id);
    return send({ type: "relay.error", id, runtimeId: settings.runtimeId, code });
  }
  function forward(body: Json): Promise<void> {
    if (isRemoteEvent(body)) {
      if (body.type === "failed" && typeof body.requestId === "string") {
        const id = requests.get(body.requestId);
        if (id) { requests.delete(body.requestId); void error(id, new Error("request_admission_failed")).catch(() => {}); }
      }
      return send({ type: "relay.event", runtimeId: settings.runtimeId, body });
    }
    const correlation = typeof body.correlationId === "string" ? body.correlationId : undefined;
    const steerId = body.type === "steer_ack" && typeof body.steerId === "string" ? body.steerId : undefined;
    const id = correlation && correlations.has(correlation) ? correlation : steerId ? steering.get(steerId) : undefined;
    if (!id) return Promise.resolve();
    correlations.delete(id);
    if (steerId) steering.delete(steerId);
    return response(id, body);
  }
  const socket = {
    get readyState() { return !stopped && settings.isConnected() ? 1 : 3; },
    send(data: unknown, callback?: (error?: Error) => void) {
      let result: Promise<void>;
      try {
        const body = JSON.parse(String(data)) as Json;
        result = forward(body);
      } catch { result = Promise.reject(new Error("remote_response_invalid")); }
      void result.then(() => callback?.(), cause => callback?.(cause instanceof Error ? cause : new Error("remote_response_failed")));
    },
  } as unknown as WebSocket;
  const session = createAuthenticatedRequestSession(socket, settings.options, settings.requestHandler,
    settings.legacyApprovals, settings.requestDelivery, settings.requestSteering);

  return {
    async dispatch(commandId: string, value: Json): Promise<void> {
      try {
        if (correlations.size >= 512 || steering.size >= 512 || requests.size >= 512)
          throw new Error("remote_command_capacity");
        const command = prepareAuthenticatedCommand(value, commandId);
        correlations.add(commandId);
        if (command.type === "authority.capabilities.request") {
          correlations.delete(commandId);
          await response(commandId, { type: "authority.capabilities.response", ok: true,
            modelCatalog: settings.modelCatalog, features: settings.features, allowedModes: [...PHONE_OWNER_MODES] });
          return;
        }
        if (command.type === "agents.subscribe.request" || command.type === "agents.unsubscribe.request") {
          subscribed = command.type === "agents.subscribe.request";
          correlations.delete(commandId);
          await response(commandId, { type: String(command.type).replace(".request", ".response"), ok: true, data: { subscribed } });
          return;
        }
        if (command.type === "steer_request") steering.set(String(command.steerId), commandId);
        if (command.type === "run_request") requests.set(String(command.requestId), commandId);
        await session.handle(command, async subscription => {
          correlations.delete(commandId);
          if (command.type === "run_request") requests.delete(String(command.requestId));
          const body = command.type === "tool_approval_response"
            ? { approvalId: command.approvalId, status: "dispatched" }
            : { requestId: command.requestId, sessionId: command.sessionId,
              ...(command.type === "subscribe_request" ? subscription : {}),
              status: command.type === "subscribe_request" ? "subscribed" : "accepted" };
          await send({ type: "relay.ack", runtimeId: settings.runtimeId, id: commandId, body });
        });
      } catch (cause) {
        if (value.type === "run_request") requests.delete(String(value.requestId));
        if (value.type === "run_request") publishRequestAdmissionFailure(socket, value, cause);
        await error(commandId, cause).catch(() => {});
      }
      finally { correlations.delete(commandId); }
    },
    changed(revision: number) {
      if (!subscribed || !Number.isSafeInteger(revision) || revision < 0) return;
      void send({ type: "relay.event", runtimeId: settings.runtimeId, body: { type: "agents.changed", revision } }).catch(() => {});
    },
    stop() { stopped = true; session.stop(); correlations.clear(); steering.clear(); requests.clear(); },
  };
}
