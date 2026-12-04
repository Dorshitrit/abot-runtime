import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type WebSocket from "ws";
import { createAuthenticatedApprovals } from "../../bridge/authenticated-approvals.js";
import { createAuthenticatedRequestDelivery } from "../../bridge/authenticated-request-delivery.js";
import { createAuthenticatedRequestSession } from "../../bridge/authenticated-request-session.js";
import { createBridgeRequestSteeringRegistry } from "../../bridge/request-steering.js";
import type { RuntimeRequestHandler } from "../composition.js";
import type { SessionStore } from "../ports.js";
import type { RuntimeRequestApprovalControls } from "../request/approval-controls.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

function fixture() {
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const controls: RuntimeRequestApprovalControls = {
    list: vi.fn(async () => []), decide: vi.fn(async () => ({ accepted: true as const })),
    attach: vi.fn<RuntimeRequestApprovalControls["attach"]>(),
    subscribeEvents(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const sessions = {
    assertInteractiveSession: async () => {},
    getRequestReplayById: async (requestId: string) => ({ requestId, sessionId: "session", events: [], finalState: null }),
  } as unknown as SessionStore;
  const approvals = createAuthenticatedApprovals();
  const delivery = createAuthenticatedRequestDelivery(controls);
  const steering = createBridgeRequestSteeringRegistry(undefined, delivery.isRequestBoundToSocket);
  const handle = vi.fn<RuntimeRequestHandler["handle"]>();
  const channels: Array<ReturnType<typeof createAuthenticatedRequestSession>> = [];
  return {
    handle, controls, delivery,
    publish(event: Record<string, unknown>) { for (const listener of listeners) listener(event); },
    channel() {
      const frames: Record<string, unknown>[] = [];
      const socket = { readyState: 1, send(data: string, callback?: () => void) { frames.push(JSON.parse(data)); callback?.(); } } as WebSocket;
      const session = createAuthenticatedRequestSession(socket, { sessionStore: sessions }, { handle, approvalControls: controls }, approvals, delivery, steering);
      channels.push(session);
      return { ...session, frames, socket };
    },
    stop() { for (const channel of channels) channel.stop(); delivery.stop(); approvals.stop(); },
  };
}

const run = (requestId: string) => ({ type: "run_request", requestId, sessionId: "session", text: "Fixture work" });
const terminal = (requestId: string, type = "completed") => ({ type, requestId, sessionId: "session", output: "done" });

test("ordinary terminal events release approval capacity across more than 512 sequential runs", async () => {
  const f = fixture();
  const channel = f.channel();
  f.handle.mockImplementation(async (view, request) => {
    view.send(JSON.stringify(terminal(request.requestId, f.handle.mock.calls.length % 2 ? "completed" : "failed")));
  });
  try {
    for (let index = 0; index < 513; index++) await channel.handle(run(`request-${index}`), () => {});
    expect(f.handle).toHaveBeenCalledTimes(513);
    expect(channel.frames).toHaveLength(513);
    expect(channel.frames.every(frame => frame.error === undefined)).toBe(true);
  } finally { f.stop(); }
});

test("ordinary completion releases every channel binding restored by a subscription", async () => {
  const f = fixture();
  const subscribed = f.channel();
  let view!: WebSocket;
  let finish!: () => void;
  f.handle.mockImplementation(async (socket, _request, options) => {
    view = socket;
    const running = new Promise<void>(resolve => { finish = resolve; });
    await options?.onAccepted?.();
    await running;
  });
  try {
    for (let index = 0; index < 513; index++) {
      const requestId = `reattached-${index}`;
      const original = f.channel();
      let accepted!: () => void;
      const admitted = new Promise<void>(resolve => { accepted = resolve; });
      const running = original.handle(run(requestId), accepted);
      await admitted;
      original.stop();
      try {
        await subscribed.handle({ type: "subscribe_request", requestId }, () => {});
        view.send(JSON.stringify(terminal(requestId)));
      } finally { finish(); await running; }
    }
    expect(subscribed.frames).toHaveLength(513);
    expect(subscribed.frames.every(frame => frame.type === "completed")).toBe(true);
    expect(f.handle).toHaveBeenCalledTimes(513);
  } finally { f.stop(); }
});

test("owner-attached ordinary requests release subscription bindings after their terminal", async () => {
  const f = fixture();
  const channel = f.channel();
  try {
    // These requests started before this Bridge, so no shared stream exists yet.
    vi.mocked(f.controls.attach).mockImplementation(async (requestId, _sessionId, view, _options, accepted) => {
      accepted?.();
      view.send(JSON.stringify(terminal(requestId)));
    });
    for (let index = 0; index < 513; index++)
      await channel.handle({ type: "subscribe_request", requestId: `owner-${index}` }, () => {});
    expect(channel.frames).toHaveLength(513);
    expect(f.controls.attach).toHaveBeenCalledTimes(513);
    expect(f.handle).not.toHaveBeenCalled();
  } finally { f.stop(); }
});

test("saved approval terminal still reaches both retained and fresh channels once", async () => {
  const f = fixture();
  const original = f.channel();
  const fresh = f.channel();
  f.handle.mockResolvedValue(undefined);
  try {
    await original.handle({ ...run("parked"), approvalMode: "durable_v1" }, () => {});
    await fresh.handle({ type: "subscribe_request", requestId: "parked" }, () => {});
    const event = { ...terminal("parked"), requestOrigin: "approval" };
    f.publish(event);
    f.publish(event);
    expect(original.frames).toEqual([event]);
    expect(fresh.frames).toEqual([event]);
  } finally { f.stop(); }
});

test("approval capacity rejection leaves no unaccepted stream reservation", async () => {
  const f = fixture();
  const channel = f.channel();
  f.handle.mockImplementation(async (view, request) => { view.send(JSON.stringify(terminal(request.requestId))); });
  try {
    for (let index = 0; index < 512; index++)
      await channel.handle({ type: "request.approvals.request", correlationId: `recover-${index}`, requestId: `recovered-${index}`, sessionId: "session" }, () => {});
    expect(channel.frames.every(frame => frame.ok === true)).toBe(true);
    await channel.handle(run("overflow"), () => {});
    expect(f.handle).not.toHaveBeenCalled();
    expect(channel.frames.at(-1)).toMatchObject({ type: "failed", requestId: "overflow", error: "approval_delivery_unavailable" });
    expect(f.delivery.attach(channel.socket, "overflow", "session")).toBe(false);
    f.publish({ ...terminal("recovered-0"), requestOrigin: "approval" });
    await channel.handle(run("overflow"), () => {});
    expect(f.handle).toHaveBeenCalledOnce();
    expect(channel.frames.at(-1)).toEqual(terminal("overflow"));
  } finally { f.stop(); }
});

test("a delayed owner attach failure cannot remove a fresh channel's adopted stream", async () => {
  const f = fixture();
  const old = f.channel(); const fresh = f.channel();
  let view!: WebSocket;
  let fail!: (error: Error) => void;
  let accepted!: () => void;
  const admitted = new Promise<void>(resolve => { accepted = resolve; });
  const attachment = new Promise<void>((_resolve, reject) => { fail = reject; });
  vi.mocked(f.controls.attach).mockImplementation(async (_requestId, _sessionId, socket, _options, onAccepted) => {
    view = socket; onAccepted?.(); await attachment;
  });
  const pending = old.handle({ type: "subscribe_request", requestId: "adopted" }, accepted);
  try {
    await admitted;
    old.stop();
    await fresh.handle({ type: "subscribe_request", requestId: "adopted" }, () => {});
    const rejection = expect(pending).rejects.toThrow("local_runtime_connection_lost");
    fail(new Error("local_runtime_connection_lost"));
    await rejection;
    view.send(JSON.stringify(terminal("adopted")));
    expect(fresh.frames).toEqual([terminal("adopted")]);
    expect(f.controls.attach).toHaveBeenCalledOnce();
    expect(f.delivery.attach(fresh.socket, "adopted", "session")).toBe(false);
  } finally { fail(new Error("fixture_stop")); await pending.catch(() => {}); f.stop(); }
});
