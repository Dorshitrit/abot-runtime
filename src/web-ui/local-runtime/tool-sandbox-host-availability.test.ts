import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { beforeEach, expect, test, vi } from "vitest";
import type { SandboxHostPreparation, SandboxHostStatus } from "../../runtime/command-sandbox/host/readiness.js";
import { readToolSandboxHostPreparation, runToolSandboxHostOperation } from "./tool-sandbox-host-availability.js";
import { handleToolSandboxHost } from "./tool-sandbox-host-routes.js";
import { issueReviewShell } from "./sandbox-review-grants.js";

const host = vi.hoisted(() => ({
  facts: vi.fn(), current: vi.fn(), passive: vi.fn(), observation: vi.fn(),
  describe: vi.fn(), setup: vi.fn(), update: vi.fn(),
}));
vi.mock("../../computer-access/host-observation.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../computer-access/host-observation.js")>(), readSystemHostFacts: host.facts,
}));
vi.mock("../../runtime/command-sandbox/host/readiness.js", () => ({
  readSandboxPreparation: host.current, readPassiveSandboxPreparation: host.passive, sandboxObservation: host.observation,
  describeSandboxHost: host.describe, setupSandboxHost: host.setup, updateSandboxHost: host.update,
}));

const point = {instanceId: "canonical-sandbox-instance", revision: 17};
const needsSetup: SandboxHostStatus = {platform: "linux", state: "setup_required", message: "Prepare this computer."};
const ready: SandboxHostStatus = {platform: "linux", state: "ready", message: "Ready"};
const idle: SandboxHostPreparation = {state: "idle"};
let originals: Set<object>;
function retain(snapshot: SandboxHostPreparation) {
  originals.add(snapshot);
  host.current.mockReturnValue(snapshot);
  host.passive.mockResolvedValue(snapshot);
}

beforeEach(() => {
  vi.resetAllMocks();
  originals = new Set([idle, needsSetup, ready]);
  host.facts.mockReturnValue({platform: "linux", kernelRelease: "6.6.0-microsoft-standard-WSL2", containerMarker: true});
  retain(idle);
  host.describe.mockResolvedValue(needsSetup);
  host.setup.mockResolvedValue(ready);
  host.update.mockResolvedValue(ready);
  host.observation.mockImplementation(value => {
    expect(originals.has(value)).toBe(true);
    return point;
  });
});

async function request(action: "status" | "preparation" | "home" | "setup" | "update", options: {
  enabled?: boolean; origin?: string; site?: string; confirmed?: boolean; appShell?: boolean; method?: string; published?: boolean;
} = {}) {
  const port = options.published ? 5217 : 8080;
  const origin = options.origin ?? `http://localhost:${port}`;
  const method = options.method ?? (["setup", "update"].includes(action) ? "POST" : "GET");
  const body = method === "POST" ? JSON.stringify({confirmed: options.confirmed ?? true}) : "";
  const headers: Record<string, string> = {host: `localhost:${port}`, origin, "sec-fetch-site": options.site ?? "same-origin",
    "content-type": "application/json", "content-length": String(Buffer.byteLength(body))};
  const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {method, headers,
    rawHeaders: ["Host", headers.host, "Origin", origin, "Content-Type", "application/json"],
    socket: {localPort: options.published ? 5177 : port, localAddress: "127.0.0.1", remoteAddress: "127.0.0.1"}});
  if (options.appShell) {
    const shell = issueReviewShell({
      ...req, method: "GET", headers: {...headers, "sec-fetch-site": "none", "sec-fetch-mode": "navigate", "sec-fetch-dest": "document"},
    } as unknown as IncomingMessage, false);
    if (!shell) throw new Error("The local settings fixture must obtain a review shell.");
    headers["x-abot-review-shell"] = shell;
  }
  const res = {status: 0, json: {} as Record<string, unknown>, destroyed: false, setHeader: vi.fn(),
    writeHead(code: number) {this.status = code;}, end(text: string) {this.json = JSON.parse(text);}};
  const url = new URL(`/web-api/runtime/tool-sandbox/${action}?environment=dev`, `http://localhost:${port}`);
  await handleToolSandboxHost(`runtime/tool-sandbox/${action}`, req as unknown as IncomingMessage,
    res as unknown as ServerResponse, url, "dev", () => options.enabled ?? false, options.published ?? false);
  return res;
}

function expectUnavailable(status: unknown) {
  expect(status).toMatchObject({platform: "linux", state: "unavailable", message: expect.stringMatching(/Docker.*future release/u)});
}

test("fresh container Home and preparation project stable unavailable state without probing or mutating the host", async () => {
  const home = await request("home");
  const preparation = await request("preparation");
  const repeated = await request("preparation");
  expect(home.status).toBe(200);
  expect(home.json.enabled).toBe(false);
  expect(home.json.preparation).toEqual(preparation.json.preparation);
  expect(preparation.json.preparation).toEqual(repeated.json.preparation);
  expect(preparation.json).toMatchObject({preparation: {state: "checked", finishedAt: expect.any(Number)}, observation: point});
  expectUnavailable((preparation.json.preparation as {status: unknown}).status);
  expect(host.describe).not.toHaveBeenCalled();
  expect(host.setup).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
});

test("enabled Home preserves the configured choice while presenting the same passive status", async () => {
  const result = await request("home", {enabled: true});
  expect(result.json.enabled).toBe(true);
  expect(host.passive).toHaveBeenCalledOnce();
  expectUnavailable((result.json.preparation as {status: unknown}).status);
});

test("a confirmed published Docker setup returns unavailable before invoking installation", async () => {
  const result = await request("setup", {published: true});
  expect(result.status).toBe(200);
  expectUnavailable(result.json.status);
  expect(result.json.observation).toEqual(point);
  expect(host.setup).not.toHaveBeenCalled();
  expect(host.update).not.toHaveBeenCalled();
  expect(host.describe).not.toHaveBeenCalled();
});

test("an earlier failed setup retains its canonical completion time and observation", async () => {
  const previous: SandboxHostPreparation = {state: "finished", status: needsSetup, finishedAt: 1234};
  retain(previous);
  const result = await readToolSandboxHostPreparation(true);
  expect(result.preparation).toMatchObject({state: "finished", finishedAt: 1234});
  expectUnavailable((result.preparation as {status: unknown}).status);
  expect(result.observation).toBe(point);
  expect(previous.status).toBe(needsSetup);
  const setup = await request("setup");
  expectUnavailable(setup.json.status);
  expect(host.setup).not.toHaveBeenCalled();
});

test("an explicit Check can recognize a working prepared container without hiding its readiness", async () => {
  host.describe.mockResolvedValue(ready);
  const result = await request("status");
  expect(result.json).toEqual({ok: true, status: ready, observation: point});
  expect(host.describe).toHaveBeenCalledOnce();
  expect(host.setup).not.toHaveBeenCalled();
});

test("a container Check projects a failed readiness result without changing its canonical observation", async () => {
  const result = await request("status");
  expectUnavailable(result.json.status);
  expect(result.json.observation).toEqual(point);
  expect(host.observation).toHaveBeenCalledWith(needsSetup);
});

test.each([
  {state: "checked", status: ready, finishedAt: 10},
  {state: "checked", status: {...needsSetup, updateAvailable: true}, finishedAt: 11},
  {state: "finished", status: {...needsSetup, busy: true}, finishedAt: 12},
  {state: "preparing", message: "Verifying existing sandbox.", operation: "update"},
] satisfies SandboxHostPreparation[])("preserves existing installation observations: %j", async snapshot => {
  retain(snapshot);
  const result = await readToolSandboxHostPreparation(true);
  expect(result.preparation).toBe(snapshot);
  expect(result.observation).toBe(point);
  await runToolSandboxHostOperation("setup");
  expect(host.setup).toHaveBeenCalledOnce();
});

test("an authorized existing-container update keeps the updater and its result", async () => {
  retain({state: "checked", status: {...needsSetup, updateAvailable: true}, finishedAt: 10});
  const result = await request("update", {appShell: true});
  expect(result.status).toBe(200);
  expect(result.json).toEqual({ok: true, status: ready, observation: point});
  expect(host.update).toHaveBeenCalledOnce();
  expect(host.setup).not.toHaveBeenCalled();
});

test.each([
  {platform: "linux", kernelRelease: "6.8.0-generic", containerMarker: false},
  {platform: "linux", kernelRelease: "6.6.0-microsoft-standard-WSL2", containerMarker: false},
  {platform: "darwin", kernelRelease: "24.0.0", containerMarker: false},
  {platform: "win32", kernelRelease: "10.0.0", containerMarker: false},
])("native and WSL setup semantics remain unchanged: %j", async facts => {
  host.facts.mockReturnValue(facts);
  const preparation = await readToolSandboxHostPreparation(false);
  expect(preparation).toEqual({preparation: idle, observation: point});
  const status = await request("status");
  expect(status.json.status).toEqual(needsSetup);
  const setup = await request("setup");
  expect(setup.json.status).toEqual(ready);
  expect(host.setup).toHaveBeenCalledOnce();
  expect(host.passive).not.toHaveBeenCalled();
});

test.each([
  {site: "cross-site"}, {origin: "https://example.test"}, {confirmed: false}, {method: "GET"},
])("setup still requires local authority and confirmation before any host read: %j", async options => {
  const result = await request("setup", {...options, published: true});
  expect([400, 403, 405]).toContain(result.status);
  expect(host.current).not.toHaveBeenCalled();
  expect(host.passive).not.toHaveBeenCalled();
  expect(host.describe).not.toHaveBeenCalled();
  expect(host.setup).not.toHaveBeenCalled();
});

test("container update retains its existing settings-shell authority", async () => {
  expect((await request("update")).status).toBe(403);
  expect(host.update).not.toHaveBeenCalled();
});
