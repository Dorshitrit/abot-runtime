import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { connectCompanionSandboxReviews } from "../../computer-access/companion/sandbox-review-client.js";
import * as store from "../../runtime/command-sandbox/review/store.js";
import { handleCompanionSandboxReviews } from "./companion-sandbox-reviews.js";
import { dialogLifetime, issueReviewShell } from "./sandbox-review-grants.js";
import { handleSandboxReviews } from "./sandbox-review-routes.js";

vi.mock("../../runtime/command-sandbox/review/store.js", () => ({
  listSandboxReviews: vi.fn(), readSandboxReview: vi.fn(), downloadSandboxPatch: vi.fn(),
  applySandboxReviewFile: vi.fn(), discardSandboxReview: vi.fn(),
}));
const origin = "http://localhost:8080", local = "/web-api/runtime/sandbox-reviews?environment=dev";
const companion = "/web-api/runtime/companion-sandbox-reviews", id = "a".repeat(64);
const peer = {hostId: "550e8400-e29b-41d4-a716-446655440001", connectionId: "550e8400-e29b-41d4-a716-446655440002",
  list: vi.fn(), download: vi.fn(), discard: vi.fn()};
const connect = vi.fn<typeof connectCompanionSandboxReviews>();
type Options = {method?: string; body?: string; headers?: Record<string, string>; remote?: string; published?: boolean};
function request(options: Options = {}) {
  const body = options.body ?? "";
  const headers = {host: "localhost:8080", origin, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate",
    "sec-fetch-dest": "iframe", "sec-fetch-user": "?1", "content-type": "application/x-www-form-urlencoded",
    "content-length": String(Buffer.byteLength(body)), ...options.headers};
  return Object.assign(Readable.from([Buffer.from(body)]), {method: options.method ?? "GET", headers, rawHeaders: ["Host", headers.host],
    socket: {remoteAddress: options.remote ?? "127.0.0.1", localAddress: "127.0.0.1", localPort: 8080}}) as unknown as IncomingMessage;
}
function shell(options: Options = {}) {
  return issueReviewShell(request({...options, headers: {"sec-fetch-dest": "document", ...options.headers}}), options.published ?? false);
}
async function visit(path: string, options: Options = {}) {
  const url = new URL(path.replaceAll("&amp;", "&"), origin);
  const req = request(options), res = Object.assign(new EventEmitter(), {
    statusCode: 200, body: "", headers: {} as Record<string,string>,
    setHeader(key: string, value: string) { this.headers[key] = value; },
    writeHead(code: number, headers: Record<string, string>) {this.statusCode = code; Object.assign(this.headers, headers);},
    end(value?: string | Buffer) { this.body = value?.toString() ?? ""; },
  });
  if (url.pathname === companion) await handleCompanionSandboxReviews(req, res as unknown as ServerResponse, url, "/fixture", options.published, connect);
  else await handleSandboxReviews("runtime/sandbox-reviews", req, res as unknown as ServerResponse, url, url.searchParams.get("environment") ?? "dev", () => "/fixture");
  return res;
}
function links(html: string, field = "href") {
  return [...html.matchAll(new RegExp(field + '="([^"]+)"', "gu"))].map(match => match[1].replaceAll("&amp;", "&"));
}
function confirmation(html: string) { return "confirmation=" + /name="confirmation" value="([a-f0-9]{64})"/u.exec(html)![1]; }
function launch(path: string, token = shell()!, options: Options = {}) {
  return visit(path, {method: "POST", body: "shell=" + token, ...options});
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(store.listSandboxReviews).mockResolvedValue([{id, createdAt: "", sourceRoot: "/fixture", count: 1}]);
  vi.mocked(store.readSandboxReview).mockResolvedValue({id, createdAt: "", sourceRoot: "/fixture", exportOnly: false, pendingPatch: false,
    files: [{path: "file.txt", before: null, after: "sample", executable: false, wasExecutable: false, status: "pending", downloadOnly: undefined}]});
  vi.mocked(store.downloadSandboxPatch).mockResolvedValue("exact patch");
  connect.mockResolvedValue(peer);
  peer.list.mockResolvedValue([{id, createdAt: "", fileCount: 1}]);
  peer.download.mockResolvedValue(Buffer.from("paired patch"));
});
afterEach(() => vi.useRealTimers());

test("only a local top-level shell can launch a user-activated frame for the selected review list", async () => {
  for (const [name, value] of Object.entries({"sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors"}))
    expect(shell({headers: {[name]: value}})).toBeUndefined();
  expect(shell({remote: "192.0.2.5"})).toBeUndefined();
  const token = shell()!;
  expect(token).toMatch(/^[0-9a-f]{64}$/u);
  for (const [name, value] of Object.entries({"sec-fetch-user": "", origin: "null", "sec-fetch-site": "cross-site", "sec-fetch-mode": "cors"}))
    expect((await launch(local, token, {headers: {[name]: value}})).statusCode).toBe(403);
  expect((await visit(local)).statusCode).toBe(403);
  expect((await launch(local, "0".repeat(64))).statusCode).toBe(403);
  expect((await launch(local + "&id=" + id, token)).statusCode).toBe(403);
  expect((await launch(local, token, {headers: {host: "127.0.0.1:8080", origin: "http://127.0.0.1:8080"}})).statusCode).toBe(403);
  expect((await launch(local, token, {remote: "192.0.2.5", published: true})).statusCode).toBe(403);
  const opened = await launch(companion, shell({remote:"192.0.2.5", published:true}), {remote:"192.0.2.5", published:true});
  expect(opened.statusCode).toBe(303);
  expect((await visit(opened.headers.location, {remote:"192.0.2.5", published:true})).statusCode).toBe(200);
  expect(store.listSandboxReviews).not.toHaveBeenCalled();
});

test("each frame hop binds its exact origin, environment, operation and deadline", async () => {
  vi.useFakeTimers();
  const opened = await launch(local), address = opened.headers.location;
  expect(opened.statusCode).toBe(303);
  expect(opened.headers["referrer-policy"]).toBe("no-referrer");
  const list = await visit(address);
  expect(list.statusCode).toBe(200);
  expect(list.headers["referrer-policy"]).toBe("strict-origin");
  expect(list.headers["content-security-policy"]).toContain("frame-ancestors 'self'");
  expect(list.body).toContain('<h1 class="sr-only">Sandbox changes</h1>');
  expect(list.body).not.toContain("abot-review-shell");
  for (const path of [address.replace("dev", "prod"), address.replace("sandbox-reviews?", "companion-sandbox-reviews?"), address + "&id=" + id])
    expect((await visit(path)).statusCode).toBe(403);
  const mismatches: Options[] = [{method:"POST"}, {headers:{"sec-fetch-dest":"document"}},
    {headers:{host:"127.0.0.1:8080",origin:"http://127.0.0.1:8080"}}];
  for (const options of mismatches) expect((await visit(address, options)).statusCode).toBe(403);
  const details = await visit(links(list.body)[0]);
  expect(details.statusCode).toBe(200);
  expect(details.body).toContain("<h1>Review sandbox changes</h1>");
  const patch = await visit(links(details.body).find(path=>path.includes("action=patch"))!);
  expect(patch.body).toBe("exact patch");
  expect(patch.headers["content-disposition"]).toContain("attachment");
  expect(patch.headers["referrer-policy"]).toBe("no-referrer");
  vi.setSystemTime(Date.now() + dialogLifetime + 1);
  expect((await visit(links(list.body)[0])).statusCode).toBe(403);
});

test("temporary session files can still be downloaded from their authorized frame", async () => {
  const session = {id, createdAt: "", sourceRoot: "", exportOnly: true, pendingPatch: false, files: [
    {path: "notes.txt", before: null, after: "contents", executable: false, wasExecutable: false, status: "pending" as const, downloadOnly: "Temporary session file"},
  ]};
  vi.mocked(store.readSandboxReview).mockResolvedValue(session);
  const opened = await launch(local), list = await visit(opened.headers.location);
  const files = await visit(links(list.body)[0]);
  const details = await visit(links(files.body).find(path => path.includes("file=0"))!);
  const url = links(details.body).find(path => path.includes("action=download"))!;
  expect((await visit(url.replace("file=0", "file=1"))).statusCode).toBe(403);
  const download = await visit(url);
  expect(download.body).toBe("contents");
  expect(download.headers["content-disposition"]).toContain("notes.txt");
  expect(download.headers["referrer-policy"]).toBe("no-referrer");
});

test("each mutation still requires live user activation and its own single-use nonce bound to that dialog", async () => {
  async function filePage() {
    const opened = await launch(local);
    const list = await visit(opened.headers.location), details = await visit(links(list.body)[0]);
    return visit(links(details.body).find(path => path.includes("file=0"))!);
  }
  const first = await filePage(), second = await filePage();
  const action = links(first.body, "action")[0], body = confirmation(first.body);
  for (const [name, value] of Object.entries({"sec-fetch-user": "", origin: "null"}))
    expect((await visit(action, {method: "POST", body, headers: {[name]: value}})).statusCode).toBe(403);
  expect((await visit(links(second.body,"action")[0], {method: "POST", body})).statusCode).toBe(403);
  expect((await visit(action.replace("file=0", "file=1"), {method: "POST", body})).statusCode).toBe(403);
  expect(store.applySandboxReviewFile).not.toHaveBeenCalled();
  const applied = await visit(action, {method: "POST", body});
  expect(applied.statusCode).toBe(303);
  expect(store.applySandboxReviewFile).toHaveBeenCalledExactlyOnceWith(join("/fixture", "command-sandbox"), id, 0, undefined);
  expect((await visit(applied.headers.location)).statusCode).toBe(200);
  expect((await visit(action, {method: "POST", body})).statusCode).toBe(403);
});

test("paired downloads and discard retain connection binding, grant, nonce and safe redirect", async () => {
  const opened = await launch(companion), list = await visit(opened.headers.location);
  const patch = links(list.body)[0], discard = links(list.body,"action")[0], body = confirmation(list.body);
  expect((await visit(patch)).body).toBe("paired patch");
  expect((await visit(patch.replace(peer.connectionId, peer.hostId))).statusCode).toBe(403);
  expect((await visit(discard, {method: "POST", body, headers: {origin: "null"}})).statusCode).toBe(403);
  expect(peer.discard).not.toHaveBeenCalled();
  const result = await visit(discard, {method: "POST", body});
  expect(result.statusCode).toBe(303);
  expect((await visit(result.headers.location)).statusCode).toBe(200);
  expect((await visit(discard, {method: "POST", body})).statusCode).toBe(403);
  expect(peer.discard).toHaveBeenCalledExactlyOnceWith(id, expect.any(AbortSignal));
});
