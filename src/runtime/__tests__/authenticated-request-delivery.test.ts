import { expect, test, vi } from "vitest";
import type WebSocket from "ws";
import { createAuthenticatedRequestDelivery } from "../../bridge/authenticated-request-delivery.js";
import { createAuthenticatedRequestSession } from "../../bridge/authenticated-request-session.js";
import { createAuthenticatedApprovals } from "../../bridge/authenticated-approvals.js";
import { createBridgeRequestSteeringRegistry } from "../../bridge/request-steering.js";
import type { RuntimeRequestHandler } from "../composition.js";
import type { SessionStore } from "../ports.js";
import type { RuntimeRequestApprovalControls } from "../request/approval-controls.js";

function sink() {
  const send = vi.fn();
  return { send, socket: { readyState: 1, send } as unknown as WebSocket };
}
const token = JSON.stringify({ type: "token", requestId: "request", sessionId: "session", text: "part" });

test("a duplicate run cannot move an accepted stream and rollback cannot remove it", () => {
  const delivery = createAuthenticatedRequestDelivery();
  const first = sink(); const second = sink();
  const original = delivery.open(first.socket, "request", "session");
  const duplicate = delivery.open(second.socket, "request", "session");
  duplicate.rollback();
  original.view.send(token);
  expect(first.send).toHaveBeenCalledOnce();
  expect(second.send).not.toHaveBeenCalled();
  expect(() => delivery.attach(second.socket, "request", "wrong-session")).toThrow("approval_scope_mismatch");
  delivery.stop();
});

test("retargets the owner stream after a signed subscription and releases the final destination", () => {
  const delivery = createAuthenticatedRequestDelivery();
  const first = sink(); const second = sink();
  const original = delivery.open(first.socket, "request", "session");
  delivery.detach(first.socket);
  original.view.send(token);
  expect(first.send).not.toHaveBeenCalled();
  expect(delivery.attach(second.socket, "request", "session")).toBe(true);
  original.view.send(token);
  original.view.send(JSON.stringify({ type: "completed", requestId: "request", sessionId: "session" }));
  expect(second.send).toHaveBeenCalledTimes(2);
  expect(delivery.attach(first.socket, "request", "session")).toBe(false);
  original.view.send(token);
  expect(second.send).toHaveBeenCalledTimes(2);
  delivery.stop();
});

test("bounds live stream destinations and releases failed-before-admission entries", () => {
  const delivery = createAuthenticatedRequestDelivery();
  const target = sink();
  for (let index = 0; index < 512; index++) delivery.open(target.socket, `request-${index}`, "session");
  expect(() => delivery.open(target.socket, "overflow", "session")).toThrow("remote_command_capacity");
  delivery.stop();
  const fresh = createAuthenticatedRequestDelivery();
  fresh.open(target.socket, "request", "session").rollback();
  expect(fresh.attach(target.socket, "request", "session")).toBe(false);
  fresh.stop();
});

test("a duplicate rejected before steering admission rolls back its new delivery after an earlier terminal", async () => {
  const delivery = createAuthenticatedRequestDelivery();
  const approvals = createAuthenticatedApprovals();
  const steering = createBridgeRequestSteeringRegistry(undefined, delivery.isRequestBoundToSocket);
  const target = sink();
  let ownerView: WebSocket | undefined;
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  const handle = vi.fn<RuntimeRequestHandler["handle"]>(async view => { ownerView = view; await running; });
  const sessionStore = { assertInteractiveSession: async () => {} } as unknown as SessionStore;
  const session = createAuthenticatedRequestSession(target.socket, { sessionStore }, { handle }, approvals, delivery, steering);
  const request = { type: "run_request", requestId: "request", sessionId: "session", text: "same identity" };
  const completed = JSON.stringify({ type: "completed", requestId: "request", sessionId: "session", output: "done" });
  const original = session.handle(request, () => {});
  try {
    await vi.waitFor(() => expect(handle).toHaveBeenCalledOnce());
    ownerView!.send(completed);
    expect(delivery.isRequestBoundToSocket(target.socket, "request")).toBe(false);
    await expect(session.handle(request, () => {})).rejects.toThrow("request_steering_request_already_active");
    expect(delivery.isRequestBoundToSocket(target.socket, "request")).toBe(false);
    expect(handle).toHaveBeenCalledOnce();
    finish();
    await original;
    handle.mockImplementationOnce(async view => { view.send(completed); });
    await session.handle(request, () => {});
    expect(handle).toHaveBeenCalledTimes(2);
    expect(delivery.isRequestBoundToSocket(target.socket, "request")).toBe(false);
  } finally {
    finish();
    await original;
    session.stop(); approvals.stop(); delivery.stop();
  }
});

test("a delayed old subscription cannot replace a fresh channel's delivery and steering binding", async () => {
  const delivery = createAuthenticatedRequestDelivery();
  const approvals = createAuthenticatedApprovals();
  const steering = createBridgeRequestSteeringRegistry(undefined, delivery.isRequestBoundToSocket);
  const old = sink(); const fresh = sink();
  fresh.send.mockImplementation((_data, callback) => callback?.());
  const replay = { requestId: "request", sessionId: "session", events: [], finalState: null };
  let releaseOld!: (value: typeof replay) => void;
  let observeRead!: () => void;
  let finish!: () => void;
  const oldRead = new Promise<typeof replay>(resolve => { releaseOld = resolve; });
  const reading = new Promise<void>(resolve => { observeRead = resolve; });
  const running = new Promise<void>(resolve => { finish = resolve; });
  const getRequestReplayById = vi.fn(async () => replay).mockImplementationOnce(() => { observeRead(); return oldRead; });
  const sessionStore = { assertInteractiveSession: async () => {}, getRequestReplayById } as unknown as SessionStore;
  const handle = vi.fn<RuntimeRequestHandler["handle"]>(async () => { await running; });
  const oldSession = createAuthenticatedRequestSession(old.socket, { sessionStore }, { handle }, approvals, delivery, steering);
  const freshSession = createAuthenticatedRequestSession(fresh.socket, { sessionStore }, { handle }, approvals, delivery, steering);
  const original = oldSession.handle({ type: "run_request", requestId: "request", sessionId: "session", text: "keep running" }, () => {});
  const oldAccepted = vi.fn(); const freshAccepted = vi.fn();
  let staleSubscription: Promise<void> | undefined;
  try {
    await vi.waitFor(() => expect(handle).toHaveBeenCalledOnce());
    staleSubscription = oldSession.handle({ type: "subscribe_request", requestId: "request" }, oldAccepted);
    await reading;
    Object.assign(old.socket, { readyState: 3 });
    oldSession.stop();
    await freshSession.handle({ type: "subscribe_request", requestId: "request" }, freshAccepted);
    expect(freshAccepted).toHaveBeenCalledExactlyOnceWith({ sessionId: "session", terminal: false });
    expect(delivery.isRequestBoundToSocket(fresh.socket, "request")).toBe(true);
    const rejected = expect(staleSubscription).rejects.toThrow("remote_authority_disconnected");
    releaseOld(replay);
    await rejected;
    expect(oldAccepted).not.toHaveBeenCalled();
    expect(delivery.isRequestBoundToSocket(fresh.socket, "request")).toBe(true);
    await freshSession.handle({ type: "steer_request", requestId: "request", steerId: "after-reconnect", text: "Still bound" }, () => {});
    expect(JSON.parse(fresh.send.mock.calls.at(-1)![0])).toMatchObject({ type: "steer_ack", accepted: true, acceptedSequence: 1 });
    expect(handle).toHaveBeenCalledOnce();
  } finally {
    releaseOld(replay); finish();
    await staleSubscription?.catch(() => {});
    await original;
    oldSession.stop(); freshSession.stop(); approvals.stop(); delivery.stop();
  }
});

test("a failed owner subscription rolls back approval events, and retry binds them before acknowledgment", async () => {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const publish = (event: Record<string, unknown>) => { for (const listener of listeners) listener(event); };
  const controls: RuntimeRequestApprovalControls = {
    list: vi.fn(async () => []), decide: vi.fn(async () => ({ accepted: true as const })),
    attach: vi.fn<RuntimeRequestApprovalControls["attach"]>(async (_requestId, _sessionId, _socket, _options, onAccepted) => { onAccepted?.(); })
      .mockRejectedValueOnce(new Error("owner_unavailable")),
    subscribeEvents(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const delivery = createAuthenticatedRequestDelivery(controls);
  const approvals = createAuthenticatedApprovals();
  const steering = createBridgeRequestSteeringRegistry(undefined, delivery.isRequestBoundToSocket);
  const target = sink();
  const sessionStore = { getRequestReplayById: async () => ({ requestId: "request", sessionId: "session", events: [], finalState: null }) } as unknown as SessionStore;
  const handle = vi.fn<RuntimeRequestHandler["handle"]>();
  const session = createAuthenticatedRequestSession(target.socket, { sessionStore }, { handle, approvalControls: controls }, approvals, delivery, steering);
  const event = { type: "event", requestOrigin: "approval", requestId: "request", sessionId: "session", name: "tool.completed" };
  const accepted = vi.fn(() => { publish(event); });
  try {
    await expect(session.handle({ type: "subscribe_request", requestId: "request" }, accepted)).rejects.toThrow("owner_unavailable");
    publish(event);
    expect(target.send).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    await session.handle({ type: "subscribe_request", requestId: "request" }, accepted);
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledExactlyOnceWith({ sessionId: "session", terminal: false }));
    expect(target.send).toHaveBeenCalledOnce();
    expect(JSON.parse(target.send.mock.calls[0]![0])).toEqual(event);
    publish({ ...event, requestOrigin: "interactive" });
    publish({ ...event, sessionId: "other-session" });
    expect(target.send).toHaveBeenCalledOnce();
    expect(handle).not.toHaveBeenCalled();
    expect(controls.list).not.toHaveBeenCalled();
    expect(controls.decide).not.toHaveBeenCalled();
  } finally { session.stop(); approvals.stop(); delivery.stop(); }
});
