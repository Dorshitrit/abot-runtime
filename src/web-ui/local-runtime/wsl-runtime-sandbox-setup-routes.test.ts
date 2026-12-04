import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { expect, test, vi } from "vitest";
import { createRuntimeWebClient } from "../app/services/runtime-web-client.js";
import { describeSandboxHost, setupSandboxHost } from "../../runtime/command-sandbox/host/readiness.js";
import { handleToolSandboxHost } from "./tool-sandbox-host-routes.js";

vi.mock("../../runtime/command-sandbox/host/readiness.js", () => ({
  describeSandboxHost: vi.fn(), setupSandboxHost: vi.fn(),
  sandboxObservation: () => ({instanceId: "local-instance", revision: 1}),
}));

test("the settings client receives the WSL execution target and only a confirmed local POST prepares Windows", async () => {
  const origin = "http://localhost:8080";
  const status = {platform: "linux", state: "setup_required" as const, windowsSandboxFromWsl: true as const, message: "Prepare ABot-Sandbox."};
  vi.mocked(describeSandboxHost).mockResolvedValue(status);
  vi.mocked(setupSandboxHost).mockResolvedValue({...status, state: "ready", message: "Ready"});

  async function route(path: RequestInfo | URL, init: RequestInit = {}) {
    const url = new URL(String(path), origin);
    const body = init.body === undefined ? [] : [Buffer.from(String(init.body))];
    const req = Object.assign(Readable.from(body), {method: init.method ?? "GET",
      headers: {host: url.host, origin, ...Object.fromEntries(new Headers(init.headers))},
      socket: {localPort: 8080, localAddress: "127.0.0.1", remoteAddress: "127.0.0.1"},
    });
    const res = {status: 0, body: "", setHeader: vi.fn(), writeHead(code: number) {this.status = code;},
      end(value: string) {this.body = value;}};
    const handled = await handleToolSandboxHost(url.pathname.slice("/web-api/".length), req as unknown as IncomingMessage,
      res as unknown as ServerResponse, url, "dev", () => null);
    expect(handled).toBe(true);
    return new Response(res.body, {status: res.status, headers: {"content-type": "application/json"}});
  }
  const client = createRuntimeWebClient({getConfig: () => ({backend: "runtime"}), getEnvironmentId: () => "dev", origin, fetchImpl: route});
  await expect(client.getToolSandboxHost()).resolves.toMatchObject({status});
  const setupPath = "/web-api/runtime/tool-sandbox/setup";
  const declined = await route(setupPath, {method: "POST", headers: {"content-type": "application/json"}, body: '{"confirmed":false}'});
  expect(declined.status).toBe(400);
  expect(setupSandboxHost).not.toHaveBeenCalled();
  await expect(client.prepareToolSandboxHost()).resolves.toMatchObject({status: {...status, state: "ready", message: "Ready"}});
  expect(setupSandboxHost).toHaveBeenCalledOnce();
});
