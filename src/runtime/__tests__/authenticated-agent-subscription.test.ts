import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { createAuthenticatedChannel } from "../../bridge/authenticated-channel.js";
import { createAuthenticatedApprovals } from "../../bridge/authenticated-approvals.js";
import { createAuthenticatedRequestDelivery } from "../../bridge/authenticated-request-delivery.js";
import { createBridgeRequestSteeringRegistry } from "../../bridge/request-steering.js";
import { createBridgeAgentSessionAccess } from "../../bridge/agent-session-access.js";
import type { RuntimeConfig, SessionStore } from "../ports.js";
import type { RuntimeRequestApprovalControls } from "../request/approval-controls.js";
import { agentsWebBoundaryFixture } from "./support/agents-web-boundary-fixture.js";
import { agentApplicationFixture, disposeAgentApplicationFixtures } from "./support/agents-application-fixture.js";

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
  await disposeAgentApplicationFixtures();
});

async function fixture(sessionId = "agent-old", terminal = false, runtimeDir?: string) {
  const bound = await agentsWebBoundaryFixture();
  cleanup.push(bound.dispose);
  const listeners = new Set<(event: Record<string, unknown>) => void>();
  const controls: RuntimeRequestApprovalControls = {
    list: vi.fn(async () => []), decide: vi.fn(async () => ({ accepted: true as const })),
    attach: vi.fn(async (_requestId, _sessionId, _socket, _options, accepted) => { accepted?.(); }),
    subscribeEvents(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const getRequestReplayById = vi.fn<SessionStore["getRequestReplayById"]>(async requestId => ({
    requestId, sessionId, events: [], finalState: terminal
      ? { status: "completed", output: "private Agent result", completedAt: 1_795_608_000_000 } : null,
  }));
  const sessions = { getRequestReplayById, getAllSessions: vi.fn(async () => []) } as unknown as SessionStore;
  const frames: Record<string, unknown>[] = [];
  const delivery = createAuthenticatedRequestDelivery(controls);
  const approvals = createAuthenticatedApprovals();
  const steering = createBridgeRequestSteeringRegistry(undefined, delivery.isRequestBoundToSocket);
  const handle = vi.fn();
  const config = { paths: { runtimeDir: runtimeDir ?? bound.root } } as RuntimeConfig;
  const channel = createAuthenticatedChannel({
    options: { runtimeConfig: config, sessionStore: sessions }, requestHandler: { handle, approvalControls: controls },
    runtimeId: "runtime", features: [], modelCatalog: null, legacyApprovals: approvals,
    requestDelivery: delivery, requestSteering: steering, isConnected: () => true,
    transmit: async message => { frames.push(message); },
  });
  cleanup.push(() => { channel.stop(); delivery.stop(); approvals.stop(); });
  const publish = async (requestId: string) => {
    for (const listener of listeners) listener({
      type: "completed", requestOrigin: "approval", requestId, sessionId, output: "private Agent result",
    });
    await new Promise<void>(resolve => setImmediate(resolve));
  };
  return { ...bound, channel, frames, controls, getRequestReplayById, handle, publish };
}

test.each([false, true])("ordinary signed subscription rejects a legacy Agent request before delivery or ACK (terminal=%s)", async terminal => {
  const f = await fixture("agent-old", terminal);
  const requestId = "legacy-agent-request";
  await f.channel.dispatch("replay", { type: "request.events.request", requestId });
  await vi.waitFor(() => expect(f.frames).toHaveLength(1));
  expect(f.frames[0]).toMatchObject({ type: "relay.response", body: { ok: false, error: "agent_session_requires_agents_workspace" } });
  f.frames.length = 0;

  await f.channel.dispatch("subscribe", { type: "subscribe_request", requestId });
  await f.publish(requestId);
  expect(f.frames).toEqual([{ type: "relay.error", id: "subscribe", runtimeId: "runtime", code: "agent_session_requires_agents_workspace" }]);
  expect(f.controls.attach).not.toHaveBeenCalled();
  expect(f.controls.decide).not.toHaveBeenCalled();
  expect(f.handle).not.toHaveBeenCalled();
});

test("an indexed Agent request is refused before the ordinary store is read", async () => {
  const app = await agentApplicationFixture();
  await app.app.send("agent-a", { messageId: "task", text: "Inspect fixture evidence.", intent: "task" });
  await app.app.whenIdle();
  const { requestId } = (await app.store.read()).attempts[0]!.request;
  const f = await fixture("chat-new", false, app.dependencies.config.paths.runtimeDir);
  await f.channel.dispatch("indexed", { type: "subscribe_request", requestId });
  expect(f.frames).toEqual([{ type: "relay.error", id: "indexed", runtimeId: "runtime", code: "agent_session_requires_agents_workspace" }]);
  expect(f.getRequestReplayById).not.toHaveBeenCalled();
  expect(f.controls.attach).not.toHaveBeenCalled();
});

test("subscription fails closed when the Agent ownership index cannot be read", async () => {
  const f = await fixture("chat-new");
  await writeFile(join(f.root, "agents", "state.json"), "invalid JSON");
  await f.channel.dispatch("corrupt", { type: "subscribe_request", requestId: "ordinary" });
  expect(f.frames).toEqual([{ type: "relay.error", id: "corrupt", runtimeId: "runtime", code: "agent_session_index_unavailable" }]);
  expect(f.getRequestReplayById).not.toHaveBeenCalled();
  expect(f.controls.attach).not.toHaveBeenCalled();
});

test("the scoped subscription reader checks the resolved session despite an ordinary hint", async () => {
  const f = await fixture();
  const access = createBridgeAgentSessionAccess(f.root, {
    getRequestReplayById: f.getRequestReplayById, getAllSessions: async () => [],
  });
  await expect(access.getRequestReplayById("legacy-agent-request", 0, "chat-new"))
    .rejects.toThrow("agent_session_requires_agents_workspace");
  expect(f.getRequestReplayById).toHaveBeenCalledExactlyOnceWith("legacy-agent-request", 0);
});

test("an ordinary subscription still receives its saved approval continuation without rerunning or deciding", async () => {
  const f = await fixture("chat-new");
  await f.channel.dispatch("ordinary", { type: "subscribe_request", requestId: "ordinary" });
  await vi.waitFor(() => expect(f.frames).toEqual([{
    type: "relay.ack", runtimeId: "runtime", id: "ordinary",
    body: { requestId: "ordinary", sessionId: "chat-new", status: "subscribed", terminal: false },
  }]));
  await f.publish("ordinary");
  await vi.waitFor(() => expect(f.frames).toHaveLength(2));
  expect(f.frames[1]).toMatchObject({ type: "relay.event", body: { type: "completed", requestId: "ordinary", sessionId: "chat-new" } });
  expect(f.controls.attach).toHaveBeenCalledOnce();
  expect(f.controls.decide).not.toHaveBeenCalled();
  expect(f.handle).not.toHaveBeenCalled();
});
