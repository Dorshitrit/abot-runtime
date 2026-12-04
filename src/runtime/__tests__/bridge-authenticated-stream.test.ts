import { once } from "node:events";
import { expect, test, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { startAgentBridge } from "../../bridge/start-agent-bridge.js";
import type { RuntimeRequestHandler } from "../composition.js";
import type { SessionStore } from "../ports.js";
import type { RequestSteeringInbox } from "../request/request-steering.js";
import { createEnvironmentPathsFixture } from "./support/environment-paths-fixture.js";
import { createSignedBridgePhone } from "./support/signed-bridge-phone.js";

test.each([
  { withOwnerSteer: true, replaceChannel: false },
  { withOwnerSteer: false, replaceChannel: false },
  { withOwnerSteer: true, replaceChannel: true },
  { withOwnerSteer: false, replaceChannel: true },
])("signed subscription restores stream and steering (owner=$withOwnerSteer, same socket=$replaceChannel)", async ({ withOwnerSteer, replaceChannel }) => {
  const environment = await createEnvironmentPathsFixture();
  const config = environment.load();
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture_listener_missing");
  const url = `ws://127.0.0.1:${address.port}`;
  const phone = await createSignedBridgePhone(config, url);
  const frames: Record<string, unknown>[] = [];
  let remote: WebSocket | undefined;
  let ownerView: WebSocket | undefined;
  let inbox: RequestSteeringInbox | undefined;
  let terminal = false;
  let connections = 0;
  let finish!: () => void;
  const running = new Promise<void>(resolve => { finish = resolve; });
  server.on("connection", socket => {
    remote = socket;
    connections++;
    socket.on("message", data => {
      const frame = phone.receive(JSON.parse(String(data)));
      if (!frame) return;
      if (frame.type === "register") {
        socket.send(JSON.stringify({ type: "registered", ok: true }));
        phone.connect(socket);
        return;
      }
      frames.push(frame);
    });
  });
  const handle = vi.fn<RuntimeRequestHandler["handle"]>(async (view, _request, options) => {
    ownerView = view;
    inbox = options?.requestSteering;
    await options?.onAccepted?.();
    await running;
  });
  const steer = vi.fn<NonNullable<RuntimeRequestHandler["steer"]>>(async (_requestId, input) => inbox!.append(input));
  const sessions = {
    assertInteractiveSession: async () => {},
    getRequestReplayById: async () => ({ requestId: "request", sessionId: "session",
      finalState: terminal ? { status: "completed", output: "done" } : null }),
  } as unknown as SessionStore;
  const bridge = startAgentBridge({ url, token: "fixture-token", runtimeConfig: config,
    requestHandler: { handle, ...(withOwnerSteer ? { steer } : {}) }, sessionStore: sessions, reconnectBaseMs: 10, reconnectMaxMs: 10,
    reconnectJitterRatio: 0, heartbeatIntervalMs: 60_000, statusLogIntervalMs: 0 });
  async function steerAndObserve(steerId: string, text: string, expected: Record<string, unknown>) {
    const after = frames.length;
    phone.send({ type: "steer_request", requestId: "request", steerId, text });
    await vi.waitFor(() => expect(frames.slice(after)).toContainEqual({
      type: "steer_ack", requestId: "request", steerId, ...expected,
    }));
  }
  try {
    await phone.ready();
    phone.send({ type: "run_request", requestId: "request", sessionId: "session", text: "stream" });
    await vi.waitFor(() => expect(frames.some(frame => frame.type === "relay.ack")).toBe(true));
    ownerView!.send(JSON.stringify({ type: "token", requestId: "request", sessionId: "session", text: "before" }));
    await vi.waitFor(() => expect(frames.some(frame => frame.text === "before")).toBe(true));
    await steerAndObserve("before-steer", "First change", { accepted: true, acceptedSequence: 1 });
    if (replaceChannel) phone.connect(remote!);
    else {
      remote!.close(1011, "fixture reconnect");
      await vi.waitFor(() => expect(connections).toBe(2));
    }
    await phone.ready();
    await steerAndObserve("unbound-steer", "No subscription yet", { accepted: false, reason: "request_not_active" });
    const after = frames.length;
    phone.send({ type: "subscribe_request", requestId: "request" });
    await vi.waitFor(() => expect(frames.slice(after)).toContainEqual(expect.objectContaining({
      type: "relay.ack", body: { requestId: "request", sessionId: "session", status: "subscribed", terminal: false },
    })));
    await steerAndObserve("after-steer", "Second change", { accepted: true, acceptedSequence: 2 });
    expect(inbox!.snapshot().updates).toEqual([
      { steerId: "before-steer", text: "First change", sequence: 1 },
      { steerId: "after-steer", text: "Second change", sequence: 2 },
    ]);
    expect(steer).toHaveBeenCalledTimes(withOwnerSteer ? 2 : 0);
    if (withOwnerSteer) expect(steer).toHaveBeenLastCalledWith("request", { steerId: "after-steer", text: "Second change" });
    ownerView!.send(JSON.stringify({ type: "token", requestId: "request", sessionId: "session", text: "after" }));
    terminal = true;
    ownerView!.send(JSON.stringify({ type: "completed", requestId: "request", sessionId: "session", output: "done" }));
    await vi.waitFor(() => expect(frames.slice(after).filter(frame => frame.type === "completed")).toHaveLength(1));
    expect(frames.slice(after).some(frame => frame.text === "after")).toBe(true);
    const afterCompletion = frames.length;
    phone.send({ type: "subscribe_request", requestId: "request" });
    await vi.waitFor(() => expect(frames.slice(afterCompletion)).toContainEqual(expect.objectContaining({
      type: "relay.ack", body: { requestId: "request", sessionId: "session", status: "subscribed", terminal: true },
    })));
    finish();
    await handle.mock.results[0]!.value;
    await steerAndObserve("late-steer", "Already finished", { accepted: false, reason: "request_not_active" });
    expect(handle).toHaveBeenCalledOnce();
  } finally {
    finish();
    await bridge.stop();
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await environment.dispose();
  }
}, 10_000);
