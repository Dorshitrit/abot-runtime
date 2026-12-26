import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import type WebSocket from "ws";
import { afterEach, expect, test, vi } from "vitest";
import { LocalRuntimeApiRouter } from "./api-router.js";
import { LocalRealtimeController } from "./realtime-controller.js";
import { LocalRequestExecution } from "./request-execution.js";
import { RealtimeClientHub } from "./realtime-hub.js";
import type { RuntimeEnvironmentRegistry } from "./environment-registry.js";
import type { ResolvedLocalRuntimeBackendOptions } from "./contracts.js";
import { traceDebug } from "../../runtime/observability/debug-logger.js";
import type { SessionRequestReplay } from "../../sessions/types.js";
import { SessionService } from "../../sessions/session-service.js";
import type { RuntimeEnvironmentServices } from "../../runtime/composition.js";
import { dispatchLocalServiceCall } from "../../runtime/local-host/app-service-dispatch.js";
import { createLocalServiceClients } from "../../runtime/local-host/client-services.js";
import type { SessionStore } from "../../runtime/ports.js";
import type { SchedulerRun } from "../../runtime/scheduler/contracts.js";

vi.mock("../../runtime/observability/debug-logger.js", () => ({ traceDebug: vi.fn() }));
afterEach(() => vi.clearAllMocks());

function fixture() {
  const replay: SessionRequestReplay = { requestId: "request", sessionId: "authoritative-session", events: [], finalState: null };
  const getRequestReplayById = vi.fn<SessionStore["getRequestReplayById"]>(async () => replay);
  const list = vi.fn(async (_session?: string) => []);
  const environments = { get: () => ({ services: { config: { paths: { runtimeDir: join(tmpdir(), `web-empty-agents-${randomUUID()}`) } }, sessions: { getRequestReplayById } }, approvals: { list } }) } as unknown as RuntimeEnvironmentRegistry;
  const clients = new RealtimeClientHub();
  const requests = new LocalRequestExecution(clients);
  const options = { defaultEnvironmentId: "dev" } as ResolvedLocalRuntimeBackendOptions;
  const sent: Record<string, unknown>[] = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1,
    send: (raw: string) => sent.push(JSON.parse(raw)),
  });
  const realtime = new LocalRealtimeController(options, environments, requests, clients);
  realtime.connect(socket as unknown as WebSocket);
  return { replay, getRequestReplayById, list, sent, requests,
    router: new LocalRuntimeApiRouter(options, environments, requests),
    resume: (sessionId?: string) => socket.emit("message", JSON.stringify({
      type: "resume_request", requestId: "request", afterSeq: 4, environment: "dev", sessionId,
    })),
  };
}

function completedResumes() {
  return vi.mocked(traceDebug).mock.calls.filter(([, event]) => event === "resume.dispatch_returned");
}

test("a reconnect after the last event still delivers the output limit with the final text", async () => {
  const f = fixture();
  f.replay.finalState = {
    status: "completed", output: "First part", outputStopReason: "max_output_tokens", completedAt: 1234,
  };
  f.resume("authoritative-session");
  await vi.waitFor(() => expect(f.sent).toEqual([{
    type: "completed", requestId: "request", sessionId: "authoritative-session", environment: "dev",
    output: "First part", outputStopReason: "max_output_tokens",
  }]));
});

test("a reconnect past the completed event still carries the inline chat target", async () => {
  const f = fixture();
  const sessionReferences = [{ start: 4, end: 8, sessionId: "prior", messageId: "msg-3", createdAt: 1234 }];
  f.replay.finalState = { status: "completed", output: "See Trip", sessionReferences, completedAt: 1235 };
  f.resume("authoritative-session");
  await vi.waitFor(() => expect(f.sent).toEqual([{
    type: "completed", requestId: "request", sessionId: "authoritative-session", environment: "dev",
    output: "See Trip", sessionReferences,
  }]));
});

async function poll(f: ReturnType<typeof fixture>, sessionId?: string, environment = "dev") {
  let payload: Record<string, unknown> = {};
  const writeHead = vi.fn();
  const response = { writeHead, end: (raw: string) => { payload = JSON.parse(raw); } } as unknown as ServerResponse;
  const query = new URLSearchParams({ afterSeq: "4", environment });
  if (sessionId) query.set("sessionId", sessionId);
  await f.router.handle({ method: "GET", url: "/web-api/requests/request/events?" + query, headers: {} } as IncomingMessage, response);
  return { payload, writeHead };
}

test("HTTP replay forwards the optional session hint without changing the response", async () => {
  const f = fixture();
  const { payload, writeHead } = await poll(f, "known-session");
  expect(f.getRequestReplayById).toHaveBeenCalledExactlyOnceWith("request", 4, "known-session");
  expect(writeHead).toHaveBeenCalledWith(200, expect.any(Object));
  expect(payload).toEqual({ ok: true, requestId: "request", events: [], finalState: null });
});

function liveRequest() {
  const f = fixture();
  f.requests.scheduledRequestOptions({
    requestId: "request", sessionId: "target", environmentId: "dev",
  } as SchedulerRun);
  for (const eventSequence of [4, 5]) {
    f.requests.publishScheduled({ type: "event", name: "progress", requestId: "request", eventSequence });
  }
  return f;
}

test("polling before persistence avoids unrelated sessions and switches to durable replay once saved", async () => {
  const f = liveRequest();
  const sessionsDir = await mkdtemp(join(tmpdir(), "web-session-replay-"));
  try {
    const sessions = new SessionService({ sessionsDir });
    const services = { sessions } as unknown as RuntimeEnvironmentServices;
    const client = createLocalServiceClients((method, args) => dispatchLocalServiceCall(services, method, args));
    f.getRequestReplayById.mockImplementation(client.sessions.getRequestReplayById);
    await writeFile(join(sessionsDir, "unrelated.json"), "must not be parsed");
    const live = await poll(f, "target");
    expect(live.payload).toEqual({ ok: true, requestId: "request", finalState: null,
      events: [{ type: "event", name: "progress", requestId: "request", eventSequence: 5 }] });
    await sessions.getOrCreateSession("target");
    expect((await poll(f, "target")).payload).toEqual(live.payload);
    await sessions.startRequestStream("target", "request");
    await sessions.appendRequestEvent("target", "request", { type: "completed", output: "stored result" });
    const saved = await poll(f, "target");
    expect(saved.payload).toMatchObject({ events: [], finalState: { status: "completed", output: "stored result" } });
  } finally {
    await rm(sessionsDir, { recursive: true, force: true });
  }
});

test("a request that settles during the first empty read returns the saved completion", async () => {
  const f = liveRequest();
  f.getRequestReplayById.mockImplementationOnce(async () => {
    f.requests.publishScheduled({ type: "completed", requestId: "request", output: "finished" });
    return null;
  });
  f.replay.sessionId = "target";
  f.replay.finalState = { status: "completed", output: "finished", completedAt: 1234 };
  expect((await poll(f, "target")).payload.finalState).toEqual(f.replay.finalState);
  expect(f.getRequestReplayById).toHaveBeenCalledTimes(2);
});

test.each([["other", "dev"], ["target", "prod"], [undefined, "prod"]])(
  "a mismatched live request cannot leak through a missed replay (%s, %s)", async (hint, environment) => {
    const f = liveRequest();
    f.getRequestReplayById.mockResolvedValue(null);
    const { payload, writeHead } = await poll(f, hint, environment);
    expect(f.getRequestReplayById).toHaveBeenCalledExactlyOnceWith("request", 4, hint);
    expect(writeHead).toHaveBeenCalledWith(404, expect.any(Object));
    expect(payload).toMatchObject({ error: "request_events_not_found", events: [] });
  },
);

test("a caller without a hint can still poll a live request in the same environment", async () => {
  const f = liveRequest();
  f.getRequestReplayById.mockResolvedValue(null);
  expect((await poll(f)).payload.events).toHaveLength(1);
  expect(f.getRequestReplayById).toHaveBeenCalledExactlyOnceWith("request", 4, undefined);
});

test.each([undefined, "authoritative-session", "unrelated-session"])(
  "resume scopes approval reads to the found request even with hint %s", async (hint) => {
    const f = fixture();
    f.resume(hint);
    await vi.waitFor(() => expect(completedResumes()).toHaveLength(1));
    expect(f.getRequestReplayById.mock.calls).toEqual([
      ["request", 4, hint],
      ["request", 4, "authoritative-session"],
    ]);
    expect(f.list).toHaveBeenCalledExactlyOnceWith("authoritative-session");
    expect(f.sent).toEqual([]);
  },
);

test("overlapping resumes retain their request scope and independent replies", async () => {
  const f = fixture();
  f.resume("authoritative-session");
  f.resume("authoritative-session");
  await vi.waitFor(() => expect(completedResumes()).toHaveLength(2));
  expect(f.getRequestReplayById.mock.calls).toHaveLength(4);
  expect(f.getRequestReplayById.mock.calls.every((args) => args[2] === "authoritative-session")).toBe(true);
  expect(f.list.mock.calls).toEqual([["authoritative-session"], ["authoritative-session"]]);
  expect(f.sent).toEqual([]);
});
