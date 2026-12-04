import type WebSocket from "ws";
import { assertInteractiveSession } from "../sessions/index.js";
import type { RuntimeRequestHandler } from "../runtime/composition.js";
import type { RunRequestMessage } from "../runtime/request/contracts.js";
import type { AgentBridgeOptions } from "./start-agent-bridge.js";
import type { AuthenticatedApprovals } from "./authenticated-approvals.js";
import type { AuthenticatedRequestDelivery } from "./authenticated-request-delivery.js";
import { handleAuthenticatedSessionMutation } from "./authenticated-session-mutation.js";
import { bindBridgeAgentSessionAccess } from "./agent-session-access.js";
import { handleAgentsBridgeMessage } from "./agents-access.js";
import { createBridgeApprovalAccess } from "./request-approval-access.js";
import { refuseUnsupportedApprovalMessage } from "./request-approval-protocol.js";
import type { BridgeRequestSteeringRegistry } from "./request-steering.js";
import { handleRuntimeReplayBridgeMessage } from "./runtime-replay.js";
import { handleSparkChatBridgeMessage, resolveBridgeSparkRequest } from "./spark-chat-access.js";

type AdmissionNotice = { sessionId: string; terminal: boolean };
type OnAccepted = (notice?: AdmissionNotice) => void | Promise<void>;

/** An authenticated phone channel uses the existing request owner and approval state. */
export function createAuthenticatedRequestSession(
  socket: WebSocket,
  options: AgentBridgeOptions,
  requestHandler: RuntimeRequestHandler,
  legacyApprovals: AuthenticatedApprovals,
  delivery: AuthenticatedRequestDelivery,
  steering: BridgeRequestSteeringRegistry,
) {
  let stopped = false;
  const agentSessions = bindBridgeAgentSessionAccess(options);
  const approvals = requestHandler.approvalControls && options.sessionStore
    ? createBridgeApprovalAccess({ controls: requestHandler.approvalControls, sessions: options.sessionStore,
      currentSocket: () => stopped ? undefined : socket, legacyController: () => legacyApprovals.controller(), steer: requestHandler.steer })
    : undefined;
  const unsubscribeTerminals = approvals && delivery.subscribeTerminals(approvals.releaseSubscription);

  async function run(message: Record<string, unknown>, onAccepted: OnAccepted) {
    const sessionId = typeof message.sessionId === "string" ? message.sessionId.trim() : "";
    const requestId = typeof message.requestId === "string" ? message.requestId : "";
    const request = await resolveBridgeSparkRequest(requestHandler.sparkChat,
      { ...message, sessionId, requestId } as RunRequestMessage);
    if (sessionId) {
      if (options.sessionStore) await options.sessionStore.assertInteractiveSession?.(sessionId);
      else await assertInteractiveSession(sessionId);
    }
    let stream: ReturnType<AuthenticatedRequestDelivery["open"]> | undefined;
    let inbox: ReturnType<BridgeRequestSteeringRegistry["open"]> | undefined;
    try {
      inbox = steering.open(requestId);
      const durable = approvals?.acceptsMode(message) === true;
      const execute = () => {
        stream = delivery.open(socket, requestId, sessionId);
        return requestHandler.handle(stream.view, request, {
          toolApprovalController: legacyApprovals.controller(!durable), requestSteering: inbox,
          onAccepted, ...(durable ? { durableApprovals: true } : {}),
        });
      };
      if (approvals && sessionId && requestId) await approvals.runRequest(socket, sessionId, requestId, execute);
      else await execute();
    } catch (error) { stream?.rollback(); throw error; }
    finally { if (inbox) await steering.close(requestId, inbox); }
  }

  return {
    async handle(message: Record<string, unknown>, onAccepted: OnAccepted): Promise<void> {
      if (stopped) throw new Error("remote_authority_disconnected");
      if (await handleAgentsBridgeMessage(socket, message, options.agents)) return;
      if (await agentSessions?.handle(socket, message)) return;
      if (await handleSparkChatBridgeMessage(socket, message, requestHandler.sparkChat)) return;
      if (refuseUnsupportedApprovalMessage(socket, message, Boolean(approvals))) return;
      if (message.type === "request.approvals.request" || message.type === "request.approval.decide.request") {
        try {
          if (typeof message.requestId === "string" && typeof message.sessionId === "string")
            delivery.attach(socket, message.requestId, message.sessionId);
        } catch (error) {
          // Approval scope validation owns its existing correlated refusal response.
          if (!(error instanceof Error) || error.message !== "approval_scope_mismatch") throw error;
        }
      }
      if (await approvals?.handleMessage(socket, message)) return;
      if (await handleAuthenticatedSessionMutation(socket, message, options.sessionStore, options.attachmentStore)) return;
      if (await handleRuntimeReplayBridgeMessage(socket, message, {
        sessionStore: options.sessionStore, attachmentStore: options.attachmentStore,
      })) return;
      if (message.type === "tool_approval_response") {
        legacyApprovals.decide(message);
        await onAccepted();
        return;
      }
      if (await steering.handleMessage(socket, message)) return;
      if (message.type === "run_request") { await run(message, onAccepted); return; }
      if (message.type === "subscribe_request") {
        const requestId = typeof message.requestId === "string" ? message.requestId : "";
        const hint = typeof message.sessionId === "string" ? message.sessionId : undefined;
        const replay = options.sessionStore && (agentSessions
          ? await agentSessions.getRequestReplayById(requestId, 0, hint)
          : await options.sessionStore.getRequestReplayById(requestId, 0));
        if (!replay) throw new Error("request_not_found");
        if (stopped || socket.readyState !== 1) throw new Error("remote_authority_disconnected");
        const notice = { sessionId: replay.sessionId, terminal: Boolean(replay.finalState) };
        if (replay.finalState) { await onAccepted(notice); return; }
        const rollback = approvals?.bindSubscription(socket, replay.sessionId, requestId);
        let attachedStream: ReturnType<AuthenticatedRequestDelivery["open"]> | undefined;
        try {
          if (delivery.attach(socket, requestId, replay.sessionId)) { await onAccepted(notice); return; }
          if (!requestHandler.approvalControls) throw new Error("request_subscription_unavailable");
          attachedStream = delivery.open(socket, requestId, replay.sessionId);
          await requestHandler.approvalControls.attach(requestId, replay.sessionId, attachedStream.view,
            { toolApprovalController: legacyApprovals.controller() },
            () => { void Promise.resolve().then(() => onAccepted(notice)).catch(() => {}); });
        } catch (error) { attachedStream?.rollback(); rollback?.(); throw error; }
        return;
      }
      throw new Error("remote_command_unsupported");
    },
    stop() {
      stopped = true;
      delivery.detach(socket);
      unsubscribeTerminals?.();
      approvals?.stop();
    },
  };
}
