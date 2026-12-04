import type WebSocket from "ws";
import type { RuntimeRequestApprovalControls } from "../runtime/request/approval-controls.js";

type Delivery = { requestId: string; sessionId: string; sink?: WebSocket; view: WebSocket; adopted: boolean };
const MAX_REQUEST_DELIVERIES = 512;

/** Mutable event destinations only: request execution and approval authority remain in their owners. */
export function createAuthenticatedRequestDelivery(controls?: RuntimeRequestApprovalControls) {
  const deliveries = new Map<string, Delivery>();
  const terminalListeners = new Set<(sessionId: string, requestId: string) => void>();
  let stopped = false;

  function matchesRequest(event: Record<string, unknown>, delivery: Delivery): boolean {
    if (event.requestId !== delivery.requestId) return false;
    return event.sessionId === undefined || event.sessionId === delivery.sessionId;
  }
  function isTerminal(event: Record<string, unknown>): boolean {
    return event.type === "completed" || event.type === "failed";
  }
  const unsubscribe = controls?.subscribeEvents(event => {
    if (event.requestOrigin !== "approval") return;
    const delivery = deliveries.get(String(event.requestId));
    if (delivery && matchesRequest(event, delivery) && isTerminal(event)) deliveries.delete(delivery.requestId);
  });

  function createView(delivery: Delivery): WebSocket {
    return {
      get readyState() { return delivery.sink?.readyState ?? 3; },
      send(data: unknown, callback?: (error?: Error) => void) {
        let event: Record<string, unknown>;
        try { event = JSON.parse(String(data)) as Record<string, unknown>; }
        catch { callback?.(new Error("remote_response_invalid")); return; }
        if (!event || !matchesRequest(event, delivery)) { callback?.(); return; }
        if (deliveries.get(delivery.requestId) !== delivery) { callback?.(); return; }
        const sink = delivery.sink;
        if (isTerminal(event)) {
          deliveries.delete(delivery.requestId);
          // Saved approval broadcasts own their terminal delivery separately.
          for (const listener of terminalListeners) listener(delivery.sessionId, delivery.requestId);
        }
        if (stopped || sink?.readyState !== 1) { callback?.(); return; }
        try { sink.send(String(data), callback); }
        catch { callback?.(new Error("remote_authority_disconnected")); }
      },
    } as WebSocket;
  }

  return {
    subscribeTerminals(listener: (sessionId: string, requestId: string) => void): () => void {
      terminalListeners.add(listener);
      return () => { terminalListeners.delete(listener); };
    },
    isRequestBoundToSocket(socket: WebSocket, requestId: string): boolean {
      if (stopped || socket.readyState !== 1) return false;
      return deliveries.get(requestId)?.sink === socket;
    },
    open(socket: WebSocket, requestId: string, sessionId: string) {
      if (stopped) throw new Error("remote_authority_disconnected");
      const existing = deliveries.get(requestId);
      if (existing) {
        if (existing.sessionId !== sessionId) throw new Error("approval_scope_mismatch");
        // A duplicate run must not move an already accepted request before owner admission.
        return { view: socket, rollback() {} };
      }
      if (deliveries.size >= MAX_REQUEST_DELIVERIES) throw new Error("remote_command_capacity");
      const delivery = { requestId, sessionId, sink: socket, adopted: false } as Delivery;
      delivery.view = createView(delivery);
      deliveries.set(requestId, delivery);
      return { view: delivery.view, rollback() {
        if (deliveries.get(requestId) === delivery && !delivery.adopted) deliveries.delete(requestId);
      } };
    },
    attach(socket: WebSocket, requestId: string, sessionId: string): boolean {
      if (stopped || socket.readyState !== 1) throw new Error("remote_authority_disconnected");
      const delivery = deliveries.get(requestId);
      if (!delivery) return false;
      if (delivery.sessionId !== sessionId) throw new Error("approval_scope_mismatch");
      delivery.sink = socket;
      delivery.adopted = true;
      return true;
    },
    detach(socket: WebSocket): void {
      for (const delivery of deliveries.values()) if (delivery.sink === socket) delivery.sink = undefined;
    },
    stop(): void { stopped = true; deliveries.clear(); terminalListeners.clear(); unsubscribe?.(); },
  };
}

export type AuthenticatedRequestDelivery = ReturnType<typeof createAuthenticatedRequestDelivery>;
