import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, expect, test, vi } from "vitest";
import { handleToolSandboxHost } from "./tool-sandbox-host-routes.js";
import { issueReviewShell } from "./sandbox-review-grants.js";
import { readSandboxAutoUpdate, setSandboxAutoUpdate } from "../../runtime/command-sandbox/host/auto-update-preference.js";

vi.mock("../../runtime/command-sandbox/host/auto-update-preference.js", () => ({
  readSandboxAutoUpdate: vi.fn(), setSandboxAutoUpdate: vi.fn(),
}));
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readSandboxAutoUpdate).mockResolvedValue({available: true, enabled: false});
});

async function request(method = "GET", body?: unknown, options: {shell?: boolean; remote?: string; site?: string; origin?: string} = {}) {
  const url = new URL("http://localhost:8080/web-api/runtime/tool-sandbox/auto-update");
  const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
    method, headers: {host: url.host, origin: options.origin ?? url.origin,
      "sec-fetch-site": options.site ?? "same-origin", "content-type": "application/json"},
    rawHeaders: ["Host", url.host], socket: {localPort: 8080, localAddress: "127.0.0.1", remoteAddress: options.remote ?? "127.0.0.1"},
  });
  if (options.shell !== false) Object.assign(req.headers, {"x-abot-review-shell": issueReviewShell({
    ...req, method: "GET", headers: {...req.headers, origin: url.origin, "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document"},
  } as unknown as IncomingMessage, false)});
  const response = {status: 0, data: {}, setHeader: vi.fn(), writeHead(code: number) {this.status = code;},
    end(value: string) {this.data = JSON.parse(value);}};
  const handled = await handleToolSandboxHost("runtime/tool-sandbox/auto-update", req as unknown as IncomingMessage,
    response as unknown as ServerResponse, url, "dev", () => { throw new Error("Machine preference has no environment"); });
  expect(handled).toBe(true);
  return response;
}

test("read is passive; a confirmed local write returns the stored preference", async () => {
  expect((await request()).data).toEqual({ok: true, available: true, enabled: false});
  expect(setSandboxAutoUpdate).not.toHaveBeenCalled();
  vi.mocked(readSandboxAutoUpdate).mockResolvedValue({available: true, enabled: true});
  expect((await request("PUT", {enabled: true, confirmed: true})).data).toEqual({ok: true, available: true, enabled: true});
  expect(setSandboxAutoUpdate).toHaveBeenCalledExactlyOnceWith(true);
});

test("requires local user authority, JSON consent, and supported methods", async () => {
  for (const input of [{shell: false}, {origin: "http://example.invalid"}, {site: "cross-site"}, {remote: "192.0.2.3"}]) {
    expect((await request("GET", undefined, input)).status).toBe(403);
    expect((await request("PUT", {enabled: true, confirmed: true}, input)).status).toBe(403);
  }
  for (const body of [{enabled: true}, {enabled: "true", confirmed: true}, {enabled: true, confirmed: true, extra: 1}])
    expect((await request("PUT", body)).status).toBe(400);
  expect((await request("POST")).status).toBe(405);
  expect(setSandboxAutoUpdate).not.toHaveBeenCalled();
  expect(readSandboxAutoUpdate).not.toHaveBeenCalled();
});

test("missing installation and read failures never acknowledge a saved preference", async () => {
  vi.mocked(setSandboxAutoUpdate).mockRejectedValueOnce(new Error("sandbox_auto_update_unavailable"));
  expect((await request("PUT", {enabled: true, confirmed: true})).status).toBe(409);
  vi.mocked(readSandboxAutoUpdate).mockRejectedValue(new Error("private host error"));
  expect((await request()).data).toEqual({ok: false, error: "sandbox_preference_unavailable"});
});
