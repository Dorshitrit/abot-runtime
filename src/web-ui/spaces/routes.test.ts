import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, expect, test, vi } from "vitest";
import { SpacesRoutes } from "./routes.js";
import { SpacesStore } from "./store.js";
import { SpaceMessageWaits } from "./wait.js";

const origin = "http://127.0.0.1:5177";
const local = { localAddress: "127.0.0.1", localPort: 5177, remoteAddress: "127.0.0.1" };

function httpRequest(path: string, body: unknown, headers: Record<string, string> = {}, remoteAddress = local.remoteAddress) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  const fields = { host: "127.0.0.1:5177", "content-type": "application/json", ...headers };
  return Object.assign(req, {
    url: path, method: "POST", headers: fields, rawHeaders: Object.entries(fields).flat(),
    socket: { ...local, remoteAddress },
  }) as unknown as IncomingMessage;
}

function httpResponse() {
  const headers = new Map<string, string>();
  const response = Object.assign(new EventEmitter(), {
    status: 0, body: "", headers, setHeader: (key: string, value: string) => { headers.set(key, value); },
    writeHead(status: number) { this.status = status; },
    end(body: string) { this.body = body; },
  });
  return { raw: response as unknown as ServerResponse, result: response };
}

async function send(request: IncomingMessage, pathname: string, published = false) {
  const routes = new SpacesRoutes("/unused", published, new AbortController().signal);
  const { raw, result } = httpResponse();
  expect(await routes.handle(request, raw, pathname)).toBe(true);
  expect(result.headers.get("cache-control")).toBe("no-store");
  return result;
}

afterEach(() => vi.restoreAllMocks());

test("owner mutations require a local same-origin browser and reject agent credentials", async () => {
  const owner = vi.spyOn(SpacesStore.prototype, "owner").mockResolvedValue({ spaces: [] });
  const path = "/spaces/owner";
  for (const request of [
    httpRequest(path, {}),
    httpRequest(path, {}, { origin: "https://example.invalid" }),
    httpRequest(path, {}, { origin, "sec-fetch-site": "cross-site" }),
    httpRequest(path, {}, { origin, "sec-fetch-site": "none" }),
    httpRequest(path, {}, { origin, authorization: "Bearer participant" }),
    httpRequest(path, {}, { origin }, "192.0.2.5"),
  ]) expect((await send(request, path)).status).toBe(403);
  expect(owner).not.toHaveBeenCalled();
  expect((await send(httpRequest(path, { action: "list" }, { origin }), path)).status).toBe(200);
  expect(owner).toHaveBeenCalledOnce();
});

test("original and replacement invitations use the registered identity and the local request origin", async () => {
  vi.spyOn(SpacesStore.prototype, "owner").mockResolvedValue({ participantId: "p", name: "Registered member", invite: "invitation" });
  const path = "/spaces/owner";
  for (const action of ["invite", "renew-invite"]) {
    const request = httpRequest(path, { action, participantId: "p", name: "Other name", url: "https://example.invalid" }, { origin });
    const result = await send(request, path);
    expect(result.status).toBe(200);
    const { invitation } = JSON.parse(result.body);
    expect(invitation).toContain("Registered member");
    expect(invitation).toContain(origin + "/spaces/agent");
    expect(invitation).not.toContain("example.invalid");
  }
});

test("local agent scope requires a bearer header, JSON, and a parameter-free route", async () => {
  const agent = vi.spyOn(SpacesStore.prototype, "agent").mockResolvedValue({ through: 4, messages: [], stopped: false });
  const path = "/spaces/agent", headers = { authorization: "Bearer credential" };
  expect((await send(httpRequest(path, { action: "read" }), path)).status).toBe(401);
  expect((await send(httpRequest(path, { action: "read" }, { ...headers, "content-type": "text/plain" }), path)).status).toBe(415);
  expect((await send(httpRequest(path + "?key=unused", {}, headers), path)).status).toBe(400);
  expect((await send(httpRequest(path, {}, { ...headers, origin: "https://example.invalid" }), path)).status).toBe(403);
  expect((await send(httpRequest(path, { action: "wait", timeoutSeconds: 301 }, headers), path)).status).toBe(400);
  expect((await send(httpRequest(path, { action: "send", text: "a".repeat(40000) }, headers), path)).status).toBe(413);
  expect(agent).not.toHaveBeenCalled();
  expect((await send(httpRequest(path, { action: "wait", timeoutSeconds: 0, discussionId: "d", ack: 3 }, headers), path)).status).toBe(200);
  expect(agent).toHaveBeenCalledExactlyOnceWith({ action: "read", discussionId: "d", ack: 3 }, "credential");
});

test("ordinary waits default to four minutes and may request up to five minutes", async () => {
  const waits = vi.spyOn(SpaceMessageWaits.prototype, "readUntilChange").mockResolvedValue({ messages: [], stopped: false });
  const path = "/spaces/agent";
  for (const seconds of [undefined, 10, 300]) {
    const request = httpRequest(path, { action: "wait", discussionId: "d", timeoutSeconds: seconds }, { authorization: "Bearer credential" });
    expect((await send(request, path)).status).toBe(200);
    expect(waits).toHaveBeenLastCalledWith(expect.any(Function), seconds ?? 240, expect.any(AbortSignal));
  }
});

test("local writers wake readers and a change during the initial read is not missed", async () => {
  const waits = new SpaceMessageWaits();
  const read = vi.fn().mockImplementationOnce(async () => {
    waits.changed();
    return { messages: [], stopped: false };
  }).mockResolvedValue({ messages: [{ id: 1 }], stopped: false });
  expect(await waits.readUntilChange(read, 25, new AbortController().signal)).toEqual({ messages: [{ id: 1 }], stopped: false });
  expect(read).toHaveBeenCalledTimes(2);
});

test("disconnected callers can leave pending waits without waiting for the next message", async () => {
  const waits = new SpaceMessageWaits(), controller = new AbortController();
  const read = vi.fn().mockResolvedValue({ messages: [], stopped: false });
  const result = waits.readUntilChange(read, 25, controller.signal);
  await Promise.resolve();
  controller.abort(new Error("client disconnected"));
  await expect(result).rejects.toThrow("client disconnected");
  expect(read).toHaveBeenCalledOnce();
});

test("owner presence reflects concurrent authenticated waits only in the selected active discussion", async () => {
  const waits = new SpaceMessageWaits();
  const controllers = [new AbortController(), new AbortController()];
  const scope = { spaceId: "s", discussionId: "d", participantId: "p" };
  const member = { id: "p", status: "joined" };
  const state = { space: { id: "s" }, discussion: { id: "d" }, activeDiscussionId: "d", members: [member] };
  const read = async () => ({ ...scope, messages: [], stopped: false });
  const results = controllers.map(controller => waits.readUntilChange(read, 25, controller.signal));
  await Promise.resolve();
  expect(waits.projectPresence(state).members).toEqual([{ ...member, status: "waiting" }]);
  for (const other of [{ space: { id: "elsewhere" } }, { discussion: { id: "archived" } }, { activeDiscussionId: null }])
    expect(waits.projectPresence({ ...state, ...other }).members).toEqual([member]);
  controllers[0].abort();
  await expect(results[0]).rejects.toThrow();
  expect(waits.projectPresence(state).members).toEqual([{ ...member, status: "waiting" }]);
  controllers[1].abort();
  await expect(results[1]).rejects.toThrow();
  expect(waits.projectPresence(state)).toEqual(state);
});
