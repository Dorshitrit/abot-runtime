import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { request, type IncomingHttpHeaders } from "node:http";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { startWebUiServer } from "../../web-ui/server.js";
import { ManagedLlamaServerManager } from "../../web-ui/managed-llama/server/manager.js";

const host = vi.hoisted(() => ({
  container: true,
  platform: "linux" as NodeJS.Platform,
  kernel: "microsoft-standard-WSL2",
  describe: vi.fn(),
  setup: vi.fn(),
  update: vi.fn(),
  install: vi.fn<() => Promise<void>>(),
}));
vi.mock("../../computer-access/host-observation.js", async (original) => ({
  ...await original<typeof import("../../computer-access/host-observation.js")>(),
  readSystemHostFacts: () => ({
    platform: host.platform, kernelRelease: host.kernel, containerMarker: host.container,
  }),
}));
vi.mock("../../runtime/command-sandbox/host/readiness.js", async (original) => ({
  ...await original<typeof import("../../runtime/command-sandbox/host/readiness.js")>(),
  describeSandboxHost: host.describe,
  setupSandboxHost: host.setup,
  updateSandboxHost: host.update,
}));

const statusPath = "/web-api/runtime/tool-sandbox/status";
const serverPath = "/web-api/runtime/managed-llama/server";
const legacyPath = "/web-api/runtime/managed-llama/status";
const readPaths = [statusPath, serverPath, legacyPath];
const containerStatus = { platform: "linux", state: "unavailable", message: "Fixture container status." };
const cleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.stubEnv("LLM_RUNTIME_CONFIG_FILE", "");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.spyOn(console, "log").mockImplementation(() => {});
  host.container = true;
  host.platform = "linux";
  host.kernel = "microsoft-standard-WSL2";
  host.describe.mockReset().mockResolvedValue(containerStatus);
  host.setup.mockReset().mockResolvedValue(containerStatus);
  host.update.mockReset().mockResolvedValue(containerStatus);
  // Only the download action is replaced; the service, manager and HTTP routers are real.
  host.install.mockReset().mockResolvedValue();
  vi.spyOn(ManagedLlamaServerManager.prototype, "install").mockImplementation(host.install);
});
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
});

type Headers = Record<string, string | undefined>;
type Response = { status: number; text: string; headers: IncomingHttpHeaders };

async function fixture(options: { trust?: string; listenHost?: string } = {}) {
  vi.stubEnv("ABOT_WEB_TRUST_LOOPBACK_PUBLISH", options.trust ?? "1");
  const rootDir = await mkdtemp(join(tmpdir(), "abot-forwarded-ob-"));
  cleanups.push(() => rm(rootDir, { recursive: true, force: true }));
  const runtime = startWebUiServer({
    backend: "runtime", rootDir, configPath: join(rootDir, "missing.json"),
    host: options.listenHost ?? "0.0.0.0", port: 0, environments: [],
    sandboxMaintenanceOnStart: false,
  });
  cleanups.push(() => runtime.close());
  const listenerPort = Number(new URL(await runtime.ready()).port);
  const connections = new Set<Socket>();
  const remember = (socket: Socket) => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    return socket;
  };
  // Preserve HTTP bytes, including Host and duplicate headers. No socket fields are fabricated.
  const forwarder = createServer((client) => {
    remember(client);
    const upstream = remember(connect({ host: "127.0.0.1", port: listenerPort }));
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  cleanups.push(async () => {
    for (const socket of connections) socket.destroy();
    if (forwarder.listening) await new Promise<void>((resolve, reject) =>
      forwarder.close(error => error ? reject(error) : resolve()));
  });
  forwarder.listen(0, "127.0.0.1");
  await once(forwarder, "listening");
  const publishedPort = (forwarder.address() as AddressInfo).port;
  expect(publishedPort).not.toBe(listenerPort);
  const authority = `localhost:${publishedPort}`;
  const origin = `http://${authority}`;
  const send = (path: string, options: {
    headers?: Headers; body?: unknown; duplicateHost?: boolean;
  } = {}) => new Promise<Response>((resolve, reject) => {
    const headers: Headers = {
      host: authority, origin, "sec-fetch-site": "same-origin",
      "content-type": "application/json", ...options.headers,
    };
    const raw = Object.entries(headers).flatMap(([name, value]) => value === undefined ? [] : [name, value]);
    if (options.duplicateHost) raw.push("Host", "attacker.example:5177");
    const outgoing = request({
      hostname: "127.0.0.1", port: publishedPort, path, agent: false,
      method: options.body === undefined ? "GET" : "POST", headers: raw,
    }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("error", reject);
      incoming.on("end", () => resolve({
        status: incoming.statusCode!, text: Buffer.concat(chunks).toString(), headers: incoming.headers,
      }));
    });
    outgoing.on("error", reject);
    outgoing.setTimeout(5_000, () => outgoing.destroy(new Error("forwarded_request_timeout")));
    outgoing.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
  return { send, origin, authority, listenerPort, publishedPort };
}

function expectNoMutations() {
  expect(host.install).not.toHaveBeenCalled();
  expect(host.setup).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
}

test("real published-port HTTP reaches sandbox and both llama status routes before explicit install", async () => {
  const f = await fixture();
  const sandbox = await f.send(statusPath);
  expect(sandbox.status).toBe(200);
  expect(JSON.parse(sandbox.text)).toMatchObject({ ok: true, status: {...containerStatus, message: expect.stringMatching(/Docker.*future release/u)} });
  expect(host.describe).toHaveBeenCalledOnce();
  for (const path of [serverPath, legacyPath]) {
    const response = await f.send(path);
    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toMatchObject({ ok: true });
    expect(response.headers["cache-control"]).toContain("no-store");
  }
  expectNoMutations();
  const installed = await f.send(serverPath + "/install", { body: {} });
  expect(installed.status).toBe(200);
  expect(JSON.parse(installed.text)).toMatchObject({ ok: true });
  expect(host.install).toHaveBeenCalledOnce();
  expect(host.setup).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
});

test.each(["disabled", "truthy-text", "native", "wsl", "non-linux", "specific-listener"])(
  "published-port access requires listener-owned Docker opt-in: %s", async kind => {
    host.container = !["native", "wsl"].includes(kind);
    if (kind === "native") host.kernel = "linux";
    if (kind === "non-linux") host.platform = "darwin";
    const f = await fixture({
      trust: kind === "disabled" ? "0" : kind === "truthy-text" ? "true" : "1",
      listenHost: kind === "specific-listener" ? "127.0.0.1" : "0.0.0.0",
    });
    for (const path of readPaths) expect((await f.send(path)).status).toBe(403);
    expect((await f.send(serverPath + "/install", { body: {} })).status).toBe(403);
    expect(host.describe).not.toHaveBeenCalled();
    expectNoMutations();
  },
);

test("forwarding cannot turn hostile, cross-origin or duplicate authority into a local action", async () => {
  const f = await fixture();
  const attempts: Array<{ headers?: Headers; duplicateHost?: boolean }> = [
    { headers: { origin: "http://attacker.example" } },
    { headers: { origin: `http://localhost:${f.listenerPort}` } },
    { headers: { origin: "null" } },
    { headers: { "sec-fetch-site": "cross-site" } },
    { headers: { host: "attacker.example:5177", origin: "http://attacker.example:5177",
      "x-forwarded-host": f.authority, "x-forwarded-port": String(f.publishedPort),
      forwarded: `host=${f.authority};proto=http` } },
    { headers: { host: `localhost.attacker.example:${f.publishedPort}` } },
    { headers: { host: f.authority + "/path" } },
    { duplicateHost: true },
  ];
  for (const attempt of attempts) {
    for (const path of readPaths) expect((await f.send(path, attempt)).status).toBe(403);
    expect((await f.send(serverPath + "/install", { ...attempt, body: {} })).status).toBe(403);
    expectNoMutations();
  }
  expect(host.describe).not.toHaveBeenCalled();
});

test("forwarded installation still requires JSON and its exact empty action body", async () => {
  const f = await fixture();
  expect((await f.send(serverPath + "/install", {
    headers: { "content-type": "text/plain" }, body: {},
  })).status).toBe(415);
  expect((await f.send(serverPath + "/install", { body: { command: "ignored" } })).status).toBe(400);
  expectNoMutations();
});

test("management access does not authorize native file reveal or local review navigation", async () => {
  const f = await fixture();
  expect((await f.send(serverPath)).status).toBe(200);
  const reveal = await f.send("/web-api/chat/files/reveal?environment=prod&sessionId=s&requestId=r&executionId=e", {
    body: {}, headers: { "sec-fetch-user": "?1" },
  });
  expect(reveal.status).toBe(403);
  const review = await f.send("/web-api/runtime/sandbox-reviews?environment=prod", {
    headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" },
  });
  expect(review.status).toBe(403);
  expectNoMutations();
});
