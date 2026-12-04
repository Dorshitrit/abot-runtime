import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { handleCompanionSandboxReviews } from "./companion-sandbox-reviews.js";

const origin = "http://localhost:8080";
const base = origin + "/web-api/runtime/companion-sandbox-reviews";
const hostId = "19797321-2844-40c7-9cc5-fb632934b370";
const connectionId = "ffc23daf-208b-4eb9-8e3f-e2ecd3a8b42c";
const id = "a".repeat(64);
const changedConnectionId = "4aa070a3-0728-4242-938b-bf68fe44ee8d";

function fixture() {
  const peer = {
    hostId, connectionId,
    list: vi.fn(async () => [{id, createdAt: "2026-11-27T09:00:00Z", fileCount: 1}]),
    download: vi.fn(async () => Buffer.from("a patch")), discard: vi.fn(async () => {}),
  };
  const connect = vi.fn(async (_root: string, expected?: {hostId: string; connectionId: string}) => {
    if (expected && (expected.hostId !== peer.hostId || expected.connectionId !== peer.connectionId))
      throw new Error("companion_review_connection_changed");
    return peer;
  });
  async function visit(address = base, options: {method?: string; body?: string; headers?: Record<string, string>; published?: boolean; remote?: string} = {}) {
    const body = options.body ?? "";
    const headers = {host: "localhost:8080", origin, "sec-fetch-site": "same-origin", "sec-fetch-dest": "document",
      "sec-fetch-mode": "navigate", "sec-fetch-user": "?1", "content-type": "application/x-www-form-urlencoded",
      "content-length": String(Buffer.byteLength(body)), ...options.headers};
    const req = Object.assign(Readable.from([Buffer.from(body)]), {method: options.method ?? "GET", headers,
      rawHeaders: ["Host", headers.host], socket: {remoteAddress: options.remote ?? "127.0.0.1", localAddress: "127.0.0.1", localPort: 8080}});
    const res = Object.assign(new EventEmitter(), {body: "", statusCode: 200, headers: new Map<string, string>(),
      setHeader(key: string, value: string) {this.headers.set(key, value);}, writeHead(code: number) {this.statusCode = code;},
      end(value?: Buffer | string) {this.body = value?.toString() ?? "";}});
    await handleCompanionSandboxReviews(req as unknown as IncomingMessage, res as unknown as ServerResponse,
      new URL(address.replaceAll("&amp;", "&"), base), "/test-root", options.published, connect);
    return res;
  }
  return {peer, connect, visit};
}

it("downloads the selected patch and discards only that proposal with one local confirmation", async () => {
  const {peer, visit, connect} = fixture();
  const list = await visit();
  expect(list.body).toContain("1 file");
  const patch = /href="([^"]+)"/u.exec(list.body)![1];
  const discard = /action="([^"]+)"/u.exec(list.body)![1];
  const body = "confirmation=" + /name="confirmation" value="([a-f0-9]{64})"/u.exec(list.body)![1];
  const download = await visit(patch);
  expect(download.body).toBe("a patch");
  expect(download.headers.get("content-disposition")).toContain("companion-aaaaaaaaaaaa.patch");
  expect(connect).toHaveBeenLastCalledWith("/test-root", {hostId, connectionId});
  expect(peer.download).toHaveBeenCalledWith(id, expect.any(AbortSignal));
  expect((await visit(discard)).statusCode).toBe(405);
  expect((await visit(discard.replace(id, "b".repeat(64)), {method: "POST", body})).statusCode).toBe(403);
  expect((await visit(discard, {method: "POST", body, headers: {origin: "https://elsewhere.invalid"}})).statusCode).toBe(403);
  expect((await visit(discard, {method: "POST", body, headers: {"sec-fetch-user": ""}})).statusCode).toBe(403);
  expect(peer.discard).not.toHaveBeenCalled();
  expect((await visit(discard, {method: "POST", body})).statusCode).toBe(303);
  expect((await visit(discard, {method: "POST", body})).statusCode).toBe(403);
  expect(peer.discard).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
});

it("rejects stale connections and forged operations without touching proposals", async () => {
  const {peer, visit} = fixture();
  const list = await visit();
  const patch = /href="([^"]+)"/u.exec(list.body)![1];
  const discard = /action="([^"]+)"/u.exec(list.body)![1];
  const body = "confirmation=" + /name="confirmation" value="([a-f0-9]{64})"/u.exec(list.body)![1];
  peer.connectionId = changedConnectionId;
  expect((await visit(patch)).body).toContain("connection changed");
  expect((await visit(discard, {method: "POST", body})).statusCode).toBe(409);
  expect((await visit(patch.replace("action=patch", "action=apply"))).statusCode).toBe(404);
  expect((await visit(patch + "&path=/tmp/example")).statusCode).toBe(404);
  expect(peer.download).not.toHaveBeenCalled();
  expect(peer.discard).not.toHaveBeenCalled();
});

it("requires local same-origin navigation or an explicitly trusted loopback publication", async () => {
  const {visit, connect} = fixture();
  expect((await visit(base, {headers: {"sec-fetch-site": "cross-site"}})).statusCode).toBe(403);
  expect((await visit(base, {headers: {"sec-fetch-mode": "cors"}})).statusCode).toBe(403);
  expect((await visit(base, {remote: "192.0.2.4"})).statusCode).toBe(403);
  expect((await visit(base, {remote: "192.0.2.4", published: true, headers: {host: "outside.invalid"}})).statusCode).toBe(403);
  expect(connect).not.toHaveBeenCalled();
  expect((await visit(base, {remote: "192.0.2.4", published: true})).statusCode).toBe(200);
  connect.mockRejectedValueOnce(new Error("companion_review_update_required"));
  expect((await visit()).body).toContain("Update the Companion");
});
