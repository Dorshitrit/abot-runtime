import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import type WebSocket from "ws";
import { afterEach, expect, test, vi } from "vitest";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";
import { LocalRequestExecution } from "../../web-ui/local-runtime/request-execution.js";
import type { RuntimeRequestHandler } from "../composition.js";
import { createSchedulerTestGate } from "./support/scheduler-test-gate.js";
import { resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createNativeSessionHttpFixture } from "./support/web-ui-native-session-http.js";
import { defaultSupervisorPresentation } from "./support/supervisor-model-phases.js";
import { createWebSavedApprovalSteeringFixture } from "./support/web-saved-approval-steering-fixture.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  resetDebugLoggerConfig();
});

test("two clients see the same permission after a settings-only save, even after restart", async () => {
  const f = await createNativeSessionHttpFixture();
  cleanup.push(() => f.close());
  const frames: unknown[] = [];
  f.connectRealtime(Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, send: (raw: string) => frames.push(JSON.parse(raw)),
  }) as unknown as WebSocket);
  const client = () => createRuntimeWebClient({
    origin: f.origin,
    getConfig: () => ({ apiBasePath: f.origin + "/web-api", backend: "runtime" }),
    getEnvironmentId: () => "prod",
  });
  const first = client(), second = client();
  await f.sessions().appendMessage("chat", "user", "Hello");
  await f.sessions("dev").appendMessage("chat", "user", "Other chat");
  const before = JSON.parse(await f.sessionBytes("chat"));
  expect(await first.loadSession("chat")).toMatchObject({ toolPermissionMode: "ask" });
  await first.setSessionPermission("chat", "full_plus");
  expect(JSON.parse(await f.sessionBytes("chat"))).toEqual({ ...before, toolPermissionMode: "full_plus" });
  expect(frames).toContainEqual({ type: "workspace_changed", environment: "prod", resources: ["session-permissions"] });
  expect(await second.getSessionPermission("chat")).toEqual({ ok: true, sessionId: "chat", toolPermissionMode: "full_plus" });
  expect(await second.getSessionPermission("chat", "dev")).toMatchObject({ toolPermissionMode: "ask" });
  await f.recreateBackend();
  expect(await second.loadSession("chat")).toMatchObject({ toolPermissionMode: "full_plus" });
  await second.setSessionPermission("chat", "ask");
  expect(await first.loadSession("chat")).toMatchObject({ toolPermissionMode: "ask" });
});

test("invalid or cross-origin saves cannot change a chat or materialize a draft", async () => {
  const f = await createNativeSessionHttpFixture();
  cleanup.push(() => f.close());
  await f.sessions().getOrCreateSession("chat");
  const before = await f.sessionBytes("chat");
  for (const toolPermissionMode of ["FULL+", "full", "future", null]) {
    expect((await f.request("POST", "/chat/permission", { toolPermissionMode })).status).toBe(400);
  }
  const rejected = await fetch(f.origin + "/web-api/chat/sessions/chat/permission?environment=prod", {
    method: "POST", headers: { "content-type": "application/json", origin: "https://other.example" },
    body: JSON.stringify({ toolPermissionMode: "full_plus" }),
  });
  expect(rejected.status).toBe(403);
  expect(await f.sessionBytes("chat")).toBe(before);
  expect((await f.request("POST", "/draft/permission", { toolPermissionMode: "full_plus" })).status).toBe(404);
  expect(await f.sessions().getSessionById("draft")).toBeNull();
  expect((await f.request("POST", "/spark-companion/permission", { toolPermissionMode: "full_plus" })).status).toBe(409);
});

test.each([true, false])("the first permission edit waits for session creation (created=%s)", async (created) => {
  const f = await createNativeSessionHttpFixture();
  cleanup.push(() => f.close());
  const create = createSchedulerTestGate(), complete = createSchedulerTestGate();
  const client = createRuntimeWebClient({
    origin: f.origin, getEnvironmentId: () => "prod",
    getConfig: () => ({ apiBasePath: f.origin + "/web-api", backend: "runtime", supportedToolPermissionModes: ["ask", "full_plus"] }),
  });
  // Pause only the owner between its acceptance reply and its first durable session write.
  const handle: RuntimeRequestHandler["handle"] = async (socket, request, options) => {
    await options?.onAccepted?.();
    await create.waiting;
    if (!created) throw new Error("session_creation_failed");
    if (request.toolPermissionMode !== "full_plus") throw new Error("captured_permission_changed");
    await f.sessions().getOrCreateSession("first", { toolPermissionMode: request.toolPermissionMode });
    socket.send(JSON.stringify({ type: "event", name: "session.messages.updated", requestId: request.requestId }));
    await complete.waiting;
  };
  const start = LocalRequestExecution.prototype.start;
  const owner = vi.spyOn(LocalRequestExecution.prototype, "start").mockImplementationOnce(function (
    this: LocalRequestExecution, response, body, environmentId, environment,
  ) {
    return start.call(this, response, body, environmentId, { ...environment, requests: { ...environment.requests, handle } });
  });
  const openings = vi.spyOn(LocalRequestExecution.prototype, "pendingSessionCreation");
  try {
    await client.postChatMessage({
      sessionId: "first", text: "Hello", attachments: [], agentMode: "reasoning",
      toolPermissionMode: "full_plus", initializeSessionPermission: true,
    });
    const update = f.request("POST", "/first/permission", { toolPermissionMode: "ask" });
    await vi.waitFor(() => expect(openings).toHaveBeenCalledWith("prod", "first"));
    expect(openings.mock.results[0].value).toBeInstanceOf(Promise);
    expect(await f.sessions().getSessionById("first")).toBeNull();
    expect((await f.request("POST", "/first/permission", { toolPermissionMode: "ask" }, "dev")).status).toBe(404);
    expect((await f.request("POST", "/other/permission", { toolPermissionMode: "ask" })).status).toBe(404);
    create.open();
    const response = await update;
    expect(response.status).toBe(created ? 200 : 404);
    if (created) {
      expect(await response.json()).toMatchObject({ sessionId: "first", toolPermissionMode: "ask" });
      expect(await client.loadSession("first")).toMatchObject({ toolPermissionMode: "ask" });
    } else {
      expect(await f.sessions().getSessionById("first")).toBeNull();
    }
  } finally {
    create.open();
    complete.open();
    owner.mockRestore();
    openings.mockRestore();
  }
});

test.each(["execution-agent-v1", "supervisor-worker-v1"] as const)(
  "the first chat stores its selection, then a preference change preserves the active request (%s)",
  async (policy) => {
    const f = await createWebSavedApprovalSteeringFixture(policy, cleanup);
    // The shared script assumes a titled conversation. A new chat also asks for a title.
    const executeStep = f.model.invoke.getMockImplementation()!;
    f.model.invoke.mockImplementation(async (input) => {
      const result = await executeStep(input);
      if (input.modelStep !== "execution.decision") return result;
      const payload = JSON.parse(result.text);
      Object.assign(payload.decision, defaultSupervisorPresentation(input));
      return { ...result, text: JSON.stringify(payload) };
    });
    const response = { writeHead: vi.fn(), end: vi.fn() } as unknown as ServerResponse;
    await f.requests.start(response, {
      sessionId: "first-chat", text: "Perform the fixture action.", toolPermissionMode: "full_access",
      initializeSessionPermission: true,
      agentMode: "reasoning", modelPreference: { profileId: "scheduled-model", scope: "all" },
    }, f.base.config.runtimeId, f.client);
    await vi.waitFor(() => expect(f.execute).toHaveBeenCalledOnce(), { timeout: 5000 });
    expect(f.requests.pendingSessionCreation(f.base.config.runtimeId, "first-chat")).toBeUndefined();
    const sessions = f.client.services.sessions;
    const before = await sessions.getSessionById("first-chat");
    expect(before?.toolPermissionMode).toBe("full_access");
    await sessions.setSessionToolPermissionMode!("first-chat", "ask");
    expect((await sessions.getSessionById("first-chat"))?.toolPermissionMode).toBe("ask");
    expect(await f.approvals.list(f.base.config.runtimeId)).toEqual([]);
    f.effect.open();
    await vi.waitFor(() => expect(f.requests.healthDetails()).toEqual([]), { timeout: 5000 });
    expect(f.execute).toHaveBeenCalledOnce();
    expect((await sessions.getSessionSnapshot("first-chat"))?.toolPermissionMode).toBe("ask");
  }, 15000,
);
