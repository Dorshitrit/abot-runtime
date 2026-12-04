import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { ExternalBridgeWebBackend } from "../external-bridge-backend.js";
import { GmailHomeRoutes } from "./routes.js";

class HomeError extends Error {
  constructor(readonly httpStatus: number, message: string) { super(message); }
}
function fixture() {
  const status = { phase: "idle", connected: true, identity: "account1", setupUrl: "https://console.cloud.google.com/" };
  const message = { threadId: "t", id: "m", subject: "Test", body: "Sample mail" };
  const service = {
    status: vi.fn(async () => status),
    attempt: vi.fn(async (_id: string) => status),
    connect: vi.fn(async (_client: unknown) => ({ attemptId: "attempt1", authorizationUrl: "https://accounts.google.com/" })),
    cancel: vi.fn(async (_id: string) => {}),
    disconnect: vi.fn(async (_id?: string) => {}),
    inbox: vi.fn(async (_identity: string, _signal: AbortSignal) => ({ messages: [{ id: "m", threadId: "t" }], partial: true })),
    message: vi.fn(async () => message),
    dispose: vi.fn(),
  };
  const allowed = vi.fn(() => true);
  const load = vi.fn(() => ({ createGmailHomeService: () => service, GmailHomeError: HomeError }));
  const routes = new GmailHomeRoutes("installation", () => undefined, allowed, load);
  function begin(method: string, path: string, body?: unknown, options: {
    headers?: Record<string, string>; peer?: string; raw?: string;
  } = {}) {
    const url = new URL("/web-api/runtime/gmail/" + path, "http://localhost:8080");
    const raw = options.raw ?? (body === undefined ? "" : JSON.stringify(body));
    const req = Object.assign(Readable.from(raw ? [Buffer.from(raw)] : []), {
      method, headers: { host: url.host, "content-type": "application/json", ...options.headers },
      socket: { localAddress: "127.0.0.1", localPort: 8080, remoteAddress: options.peer ?? "127.0.0.1" },
    });
    const headers: Record<string, string> = {};
    const result = { status: 0, data: {} as Record<string, unknown>, headers };
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      setHeader(key: string, value: string) { headers[key] = value; },
      writeHead(status: number) { result.status = status; },
      end(data: string) { result.data = JSON.parse(data); },
    });
    const done = routes.handle(url.pathname.slice("/web-api/".length), req as unknown as IncomingMessage,
      res as unknown as ServerResponse, url).then(() => result);
    return { res, done };
  }
  function call(...args: Parameters<typeof begin>) { return begin(...args).done; }
  return { allowed, load, routes, service, call, begin };
}

describe("Gmail Home local HTTP transport", () => {
  it.each(["gmail", "google-calendar"])("keeps %s account requests off the external bridge", async (id) => {
    const bridge = new ExternalBridgeWebBackend({ apiBaseUrl: "", apiToken: "", realtimeUrl: "",
      healthUrl: "", agentModeUrl: "", assistantHostUrl: "" });
    const response = { writeHead: vi.fn(), end: vi.fn() };
    for (const action of ["status", "connect", "inbox", "thread", "upcoming", "cancel", "disconnect"]) {
      await expect(bridge.handleHttp({} as IncomingMessage, response as unknown as ServerResponse,
        `/web-api/runtime/${id}/${action}`)).resolves.toBe(true);
      expect(response.writeHead).toHaveBeenLastCalledWith(403, expect.anything());
    }
  });

  it("binds only the fixed operations, account identities and the initiating OAuth attempt", async () => {
    const f = fixture();
    const client = { installed: { client_id: "example" } };
    expect((await f.call("GET", "status")).data).toMatchObject({ available: true, connected: true });
    expect((await f.call("POST", "connect", { client })).data).toMatchObject({ ok: true, attemptId: "attempt1" });
    expect(f.service.connect).toHaveBeenCalledWith(client);
    expect((await f.call("GET", "status?attemptId=attempt1")).data).toMatchObject({ identity: "account1" });
    expect(f.service.attempt).toHaveBeenCalledWith("attempt1");
    const inbox = await f.call("GET", "inbox?identity=account1");
    expect(inbox.data).toMatchObject({ messages: [{ id: "m", threadId: "t" }], partial: true });
    expect(inbox.headers).toMatchObject({ "cache-control": "private, no-store", "cross-origin-resource-policy": "same-origin" });
    expect(f.service.inbox).toHaveBeenCalledWith("account1", expect.any(AbortSignal));
    expect((await f.call("POST", "thread", { identity: "account1", threadId: "t", messageId: "m" })).data).toMatchObject({
      message: { id: "m", body: "Sample mail" },
    });
    expect(f.service.message).toHaveBeenCalledWith("account1", "t", "m", expect.any(AbortSignal));
    await f.call("POST", "cancel", { attemptId: "attempt1" });
    expect(f.service.cancel).toHaveBeenCalledWith("attempt1");
    await f.call("POST", "disconnect", { identity: "account1" });
    expect(f.service.disconnect).toHaveBeenCalledWith("account1");
    expect(f.load).toHaveBeenCalledTimes(1);
  });

  it("requires direct local authority for reads and same-origin JSON for mutations before loading private data", async () => {
    const f = fixture();
    expect((await f.call("GET", "status", undefined, { peer: "198.51.100.1" })).status).toBe(403);
    expect((await f.call("GET", "inbox?identity=a", undefined, { headers: { origin: "https://example.org" } })).status).toBe(403);
    expect((await f.call("GET", "status", undefined, { headers: { "sec-fetch-site": "same-site" } })).status).toBe(403);
    expect((await f.call("POST", "disconnect", {}, { headers: { "content-type": "text/plain" } })).status).toBe(415);
    expect((await f.call("GET", "disconnect")).status).toBe(405);
    expect((await f.call("POST", "unknown", {})).status).toBe(404);
    expect(f.load).not.toHaveBeenCalled();
  });

  it("limits files and references, rejects unrecognized fields and redacts unexpected exceptions", async () => {
    const f = fixture();
    expect((await f.call("POST", "connect", { client: { fill: "x".repeat(65560) } })).status).toBe(413);
    expect((await f.call("POST", "connect", { path: "/local-file" })).status).toBe(400);
    expect((await f.call("POST", "connect", undefined, { raw: "not json" })).status).toBe(400);
    expect((await f.call("POST", "thread", { identity: "a", threadId: "t", messageId: "m", tool: "other" })).status).toBe(400);
    expect((await f.call("GET", "inbox?identity=a&identity=b")).status).toBe(400);
    expect((await f.call("GET", "inbox")).status).toBe(400);
    expect(f.service.connect).not.toHaveBeenCalled();
    f.service.status.mockRejectedValueOnce(new Error("private filesystem details"));
    expect(JSON.stringify((await f.call("GET", "status")).data)).not.toContain("private filesystem details");
    f.service.attempt.mockRejectedValueOnce(new HomeError(409, "Attempt expired."));
    expect(await f.call("GET", "status?attemptId=old")).toMatchObject({ status: 409, data: { message: "Attempt expired." } });
  });

  it("hides disabled Gmail and keeps local disconnection available independently of Home access", async () => {
    const f = fixture();
    f.allowed.mockReturnValue(false);
    expect((await f.call("GET", "status")).data).toEqual({ ok: true, available: false, connected: false, phase: "idle" });
    expect((await f.call("GET", "inbox?identity=x")).status).toBe(403);
    expect(f.load).not.toHaveBeenCalled();
    expect((await f.call("POST", "disconnect", { identity: "x" })).status).toBe(200);
    f.routes.dispose();
    expect(f.service.dispose).toHaveBeenCalledOnce();
    expect((await f.call("POST", "disconnect", {})).status).toBe(503);
  });

  it("cancels active mailbox reads when the browser leaves", async () => {
    const f = fixture();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    f.service.inbox.mockImplementation(async (_identity, signal) => {
      started();
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { messages: [], partial: true };
    });
    const pending = f.begin("GET", "inbox?identity=x");
    await ready;
    pending.res.destroyed = true;
    pending.res.emit("close");
    expect((await pending.done).status).toBe(0);
  });
});
