import type WebSocket from "ws";
import type { RuntimeRequestHandler } from "../runtime/composition.js";
import type { AgentBridgeOptions } from "./start-agent-bridge.js";
import { createRemoteAuthority } from "./remote-authority/index.js";
import { createAuthenticatedChannel } from "./authenticated-channel.js";
import { createAuthenticatedApprovals } from "./authenticated-approvals.js";
import { createAuthenticatedRequestDelivery } from "./authenticated-request-delivery.js";
import { createBridgeRequestSteeringRegistry } from "./request-steering.js";
import { assertBridgeAgentSessionScope } from "./agent-session-access.js";

type Json = Record<string, unknown>;
type Options = { options: AgentBridgeOptions; requestHandler: RuntimeRequestHandler; runtimeId: string;
  url: string; features: string[]; modelCatalog: unknown; currentSocket(): WebSocket | undefined };

/** The only application-message entry from an external Socket; transport credentials grant no execution. */
export function createAuthenticatedBridgeTransport(settings: Options) {
  assertBridgeAgentSessionScope(settings.options);
  const authority = settings.options.runtimeConfig ? createRemoteAuthority(settings.options.runtimeConfig) : undefined;
  const origin = new URL(settings.url);
  origin.protocol = origin.protocol === "wss:" ? "https:" : "http:";
  const binding = { runtimeId: settings.runtimeId, serverOrigin: origin.origin };
  const channels = new Map<string, { token: string; session: ReturnType<typeof createAuthenticatedChannel> }>();
  const legacyApprovals = createAuthenticatedApprovals();
  const requestDelivery = createAuthenticatedRequestDelivery(settings.requestHandler.approvalControls);
  const requestSteering = createBridgeRequestSteeringRegistry(settings.requestHandler.steer,
    requestDelivery.isRequestBoundToSocket);
  let admission = Promise.resolve();

  function current(socket: WebSocket) { return settings.currentSocket() === socket && socket.readyState === 1; }
  async function transmit(socket: WebSocket, value: unknown) {
    if (!current(socket)) throw new Error("remote_authority_disconnected");
    await new Promise<void>((resolve, reject) => socket.send(JSON.stringify(value), error => error ? reject(error) : resolve()));
  }
  function unavailable(socket: WebSocket, channelId?: unknown) {
    if (!current(socket)) return;
    socket.send(JSON.stringify({ type: "authority.required", code: "remote_authority_required",
      ...(typeof channelId === "string" && channelId.length <= 128 ? { channelId } : {}) }), () => {});
  }

  return {
    receive(socket: WebSocket, connectionId: number, message: Json): Promise<void> {
      const next = admission.then(async () => {
        if (!current(socket)) return;
        if (!authority) { unavailable(socket, message.channelId); return; }
        const connection = String(connectionId);
        if (message.type === "authority.close") {
          if (typeof message.channelId !== "string" || Object.keys(message).some(key => !["type", "channelId"].includes(key))) return;
          authority.close(message.channelId, connection);
          channels.get(message.channelId)?.session.stop();
          channels.delete(message.channelId);
          return;
        }
        if (message.type === "authority.pair") {
          const frame = await authority.pair(message, binding);
          await transmit(socket, frame);
          return;
        }
        if (message.type === "authority.hello") {
          const frame = await authority.hello(message, binding, connection);
          await transmit(socket, frame);
          return;
        }
        if (message.type !== "authority.command") { unavailable(socket, message.channelId); return; }
        const accepted = await authority.accept(message, binding, connection);
        if (!current(socket)) return;
        let channel = channels.get(accepted.channelId);
        if (!channel || channel.token !== accepted.channelToken) {
          channel?.session.stop();
          const channelId = accepted.channelId;
          const channelToken = accepted.channelToken;
          channel = { token: channelToken, session: createAuthenticatedChannel({ ...settings, legacyApprovals, requestDelivery, requestSteering, isConnected: () => current(socket),
            transmit: async inner => transmit(socket, await authority.message(channelId, inner, channelToken)) }) };
          channels.set(channelId, channel);
        }
        // Only authentication/counter admission is serialized. Execution can wait for later signed approvals.
        void channel.session.dispatch(accepted.commandId, accepted.command);
      });
      admission = next.catch(() => {});
      return next.catch(() => { unavailable(socket, message.channelId); });
    },
    changed(revision: number) { for (const channel of channels.values()) channel.session.changed(revision); },
    disconnect(connectionId: number) {
      authority?.disconnect(String(connectionId));
      for (const channel of channels.values()) channel.session.stop();
      channels.clear();
    },
    stop(connectionId: number) {
      authority?.disconnect(String(connectionId));
      for (const channel of channels.values()) channel.session.stop();
      channels.clear();
      legacyApprovals.stop();
      requestDelivery.stop();
    },
  };
}
