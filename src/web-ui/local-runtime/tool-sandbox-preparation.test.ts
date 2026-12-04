import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ReportPreparation } from "../../runtime/command-sandbox/host/preparation-progress.js";

const host = vi.hoisted(() => ({
  readIdentity: vi.fn(), packageGuest: vi.fn(), runHost: vi.fn(), limaShell: vi.fn(), prepareLima: vi.fn(),
  withSandboxSetupLock: vi.fn(), readSandboxIdentityHint: vi.fn(), inspectSandboxHelperUpdate: vi.fn(),
  updateSandboxHelper: vi.fn(), recordVerifiedSandboxHelper: vi.fn(), previousSandboxHelperDigest: vi.fn(),
  readPendingHelperUpdate: vi.fn(), beginSandboxHelperUpdate: vi.fn(), readVerifiedSandboxDigest: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
  readFile: async (path: string) => {
    if (path !== "/etc/os-release") throw new Error("unexpected fixture filesystem read");
    return "ID=debian";
  },
  access: vi.fn(),
}));
// The native Linux and Lima fixtures must keep their selected owner on WSL test hosts.
vi.mock("../../runtime/command-sandbox/host/wsl-runtime-provider.js", () => ({usesManagedWindowsSandbox: () => false}));
vi.mock("../../runtime/command-sandbox/host/ownership.js", () => ({readIdentity: host.readIdentity}));
vi.mock("../../runtime/command-sandbox/host/bootstrap.js", () => ({
  packageGuest: host.packageGuest, sha256: () => "digest", attestation: () => "attestation", bootstrapGuest: () => "bootstrap", guestNodeArgs: [],
}));
vi.mock("../../runtime/command-sandbox/host/process.js", () => ({
  hostHome: () => "/fixture", hostEnvironment: () => ({}), runHost: host.runHost,
}));
vi.mock("../../runtime/command-sandbox/host/lima.js", () => ({limaShell: host.limaShell, prepareLima: host.prepareLima}));
vi.mock("../../runtime/command-sandbox/host/wsl.js", () => ({}));
vi.mock("../../runtime/command-sandbox/host/setup-lock.js", () => ({withSandboxSetupLock: host.withSandboxSetupLock}));
vi.mock("../../runtime/command-sandbox/host/helper-update.js", () => ({
  pendingLimaSetup: async () => false,
  readSandboxIdentityHint: host.readSandboxIdentityHint, inspectSandboxHelperUpdate: host.inspectSandboxHelperUpdate,
  updateSandboxHelper: host.updateSandboxHelper, recordVerifiedSandboxHelper: host.recordVerifiedSandboxHelper,
  previousSandboxHelperDigest: host.previousSandboxHelperDigest,
  readPendingHelperUpdate: host.readPendingHelperUpdate, beginSandboxHelperUpdate: host.beginSandboxHelperUpdate,
  readVerifiedSandboxDigest: host.readVerifiedSandboxDigest,
  isExistingSandboxInstallation: async () => false, startExistingSandbox: vi.fn(),
}));
vi.mock("../../runtime/command-sandbox/host/command-activity.js", () => ({
  assertSandboxCommandsIdle: vi.fn(), registerSandboxCommand: async () => async () => {},
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return {resolve, promise};
}

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.stubGlobal("process", {...process, platform: "darwin", arch: "arm64"});
  host.withSandboxSetupLock.mockImplementation((_directory, action) => action());
  host.readIdentity.mockResolvedValue("owned");
  host.packageGuest.mockResolvedValue(Buffer.from("helper"));
  host.limaShell.mockResolvedValue({file: "fake-guest", args: [], env: {}});
  host.runHost.mockImplementation(async (_invocation, options) => options.stage === "guest_readiness" ? "ready" : "1700");
});
afterEach(() => vi.unstubAllGlobals());

async function routes(readEnabled: (environmentId: string) => boolean | null = () => null) {
  const {handleToolSandboxHost} = await import("./tool-sandbox-host-routes.js");
  const {issueReviewShell} = await import("./sandbox-review-grants.js");
  return function request(action: "status" | "preparation" | "setup" | "update" | "home", options: {
    method?: string; remote?: string; site?: string | null; origin?: string | null; confirmed?: boolean; query?: string; appShell?: boolean;
  } = {}) {
    const method = options.method ?? (action === "setup" || action === "update" ? "POST" : "GET");
    const body = method === "POST" ? JSON.stringify({confirmed: options.confirmed ?? true}) : "";
    const req = Object.assign(Readable.from(body ? [Buffer.from(body)] : []), {method,
      headers: {host: "localhost:8080", origin: options.origin === null ? undefined : options.origin ?? "http://localhost:8080",
        "sec-fetch-site": options.site === null ? undefined : options.site ?? "same-origin",
        "content-type": "application/json", "content-length": String(Buffer.byteLength(body))},
      rawHeaders: ["Host", "localhost:8080"], socket: {localPort: 8080, localAddress: "127.0.0.1", remoteAddress: options.remote ?? "127.0.0.1"}});
    if (options.appShell) Object.assign(req.headers, {"x-abot-review-shell": issueReviewShell({
      ...req, method: "GET", headers: {...req.headers, "sec-fetch-site":"none", "sec-fetch-mode":"navigate", "sec-fetch-dest":"document"},
    } as unknown as IncomingMessage, false)});
    const response = {status: 0, json: {} as Record<string, unknown>, headers: {} as Record<string,string>, destroyed: false,
      setHeader(name: string, value: string) {this.headers[name] = value;},
      writeHead(status: number, headers: Record<string,string>) {this.status = status; Object.assign(this.headers, headers);},
      end(text: string) {this.json = JSON.parse(text) as Record<string, unknown>;}};
    const url = new URL("/web-api/runtime/tool-sandbox/" + action + (options.query ?? ""), "http://localhost:8080");
    const finished = handleToolSandboxHost("runtime/tool-sandbox/" + action, req as unknown as IncomingMessage,
      response as unknown as ServerResponse, url, "dev", readEnabled).then(() => response);
    return {response, finished};
  };
}

test("only a confirmed update from the local app invokes the updater, never fresh setup", async () => {
  const request = await routes();
  host.inspectSandboxHelperUpdate.mockResolvedValue(true);
  for (const options of [{}, {origin: null, appShell:true}, {site:"cross-site", appShell:true}, {remote:"192.0.2.1", appShell:true}])
    expect((await request("update", options).finished).status).toBe(403);
  expect((await request("update", {appShell: true, method: "GET"}).finished).status).toBe(405);
  expect((await request("update", {appShell: true, confirmed: false}).finished).status).toBe(400);
  expect(host.withSandboxSetupLock).not.toHaveBeenCalled();
  expect((await request("update", {appShell: true}).finished).json).toMatchObject({ok:true, status:{state:"ready"}});
  expect(host.updateSandboxHelper).toHaveBeenCalledOnce();
  expect(host.recordVerifiedSandboxHelper).toHaveBeenCalledOnce();
  expect(host.prepareLima).not.toHaveBeenCalled();
});

test("Plugins and enabled Home expose the passive update hint without a check or a mutation", async () => {
  const request = await routes(id => id === "dev");
  host.readSandboxIdentityHint.mockResolvedValue("owned");
  host.inspectSandboxHelperUpdate.mockResolvedValue(true);
  const snapshot = {state: "checked", finishedAt: expect.any(Number), status: {state: "setup_required", updateAvailable: true}};
  expect((await request("home", {query: "?environment=off"}).finished).json).toMatchObject({enabled:false, preparation:{state:"idle"}});
  expect(host.readSandboxIdentityHint).not.toHaveBeenCalled();
  expect((await request("preparation").finished).json).toMatchObject({preparation: snapshot});
  expect((await request("home").finished).json).toMatchObject({enabled:true, preparation: snapshot});
  expect(host.readSandboxIdentityHint).toHaveBeenCalledTimes(2);
  expect(host.readIdentity).not.toHaveBeenCalled();
  expect(host.runHost).not.toHaveBeenCalled();
  expect(host.updateSandboxHelper).not.toHaveBeenCalled();
  expect(host.prepareLima).not.toHaveBeenCalled();
});

test("an existing helper that needs an update is never replaced by the setup endpoint", async () => {
  const request = await routes();
  host.readIdentity.mockRejectedValueOnce(new Error("lima_not_running"));
  host.readSandboxIdentityHint.mockResolvedValue("owned");
  host.inspectSandboxHelperUpdate.mockResolvedValue(true);
  expect((await request("setup").finished).json).toMatchObject({ok:true, status:{state:"setup_required", updateAvailable:true}});
  expect(host.updateSandboxHelper).not.toHaveBeenCalled();
  expect(host.prepareLima).not.toHaveBeenCalled();
});

test("Home reads the selected environment setting and passive status", async () => {
  const enabled = new Map([["dev", true], ["work", false]]);
  const readEnabled = vi.fn((id: string) => enabled.get(id) ?? null);
  const request = await routes(readEnabled);
  for (const [query, expected] of [["", true], ["?environment=WORK", false], ["?environmentId=unknown", null], ["?environment=", null]] as const) {
    const {status, headers, json} = await request("home", {query, origin: null}).finished;
    expect(status).toBe(200);
    expect(headers["cache-control"]).toBe("no-store");
    expect(json).toEqual({ok: true, enabled: expected, preparation: {state: "idle"}});
  }
  expect(readEnabled.mock.calls).toEqual([["dev"], ["work"], ["unknown"], [""]]);
  expect(host.readIdentity).not.toHaveBeenCalled();
  expect(host.runHost).not.toHaveBeenCalled();
  expect(host.withSandboxSetupLock).not.toHaveBeenCalled();
  const last = (await request("status").finished).json.status;
  const reads = host.readIdentity.mock.calls.length;
  expect((await request("home").finished).json).toEqual({ok: true, enabled: true,
    preparation: {state: "checked", status: last, finishedAt: expect.any(Number)}});
  expect(host.readIdentity).toHaveBeenCalledTimes(reads);
});

test("Home rejects remote, cross-site, and non-GET requests before reading local state", async () => {
  const readEnabled = vi.fn(() => true);
  const request = await routes(readEnabled);
  for (const options of [{remote: "192.0.2.5"}, {site: "cross-site"}, {origin: "https://outside.invalid"}, {site: null, origin: null}]) {
    const {status, json} = await request("home", options).finished;
    expect(status).toBe(403);
    expect(json).toEqual({ok: false, error: "local_request_required"});
  }
  expect(await request("home", {method: "POST"}).finished).toMatchObject({
    status: 405, headers: {allow: "GET"}, json: {ok: false, error: "method_not_allowed"},
  });
  expect(readEnabled).not.toHaveBeenCalled();
  expect(host.readIdentity).not.toHaveBeenCalled();
});

test("a local refresh reads passive status and cannot start or probe a host", async () => {
  const request = await routes();
  expect(await request("preparation").finished).toMatchObject({
    status: 200, headers: {"cache-control": "no-store"}, json: {ok: true, preparation: {state: "idle"}},
  });
  for (const options of [{remote:"192.0.2.5"}, {site:"cross-site"}, {origin:"https://outside.invalid"}])
    expect((await request("preparation", options).finished).status).toBe(403);
  expect(await request("preparation", {method:"POST"}).finished).toMatchObject({status: 405, headers: {allow:"GET"}});
  expect((await request("setup", {confirmed: false}).finished).status).toBe(400);
  expect(host.withSandboxSetupLock).not.toHaveBeenCalled();
  expect(host.readIdentity).not.toHaveBeenCalled();
  expect(host.runHost).not.toHaveBeenCalled();
});

test("refresh rejoins setup after the original POST disconnects and observes the final verification and result", async () => {
  const request = await routes();
  const lock = deferred(), enteredLock = deferred(), installing = deferred(), continueInstall = deferred(), verification = deferred(), finishVerify = deferred();
  host.withSandboxSetupLock.mockImplementation(async (_directory, action) => { enteredLock.resolve(); await lock.promise; return action(); });
  host.readIdentity.mockRejectedValueOnce(new Error("guest_identity_invalid"));
  host.prepareLima.mockImplementation(async (_identity, _helper, report: ReportPreparation) => {
    report("lima_start"); installing.resolve(); await continueInstall.promise;
  });
  host.runHost.mockImplementation(async (_invocation, options) => {
    if (options.stage !== "guest_readiness") return "1700";
    verification.resolve(); await finishVerify.promise; return "ready";
  });
  const original = request("setup");
  await enteredLock.promise;
  original.response.destroyed = true;
  expect((await request("preparation").finished).json).toMatchObject({preparation: {state:"preparing", message: "Checking the current sandbox installation."}});
  lock.resolve();
  await installing.promise;
  expect((await request("preparation").finished).json).toMatchObject({preparation: {state:"preparing", message: expect.stringContaining("Starting the private Lima VM")}});
  const reads = host.readIdentity.mock.calls.length;
  const live = request("status").finished, joined = request("setup").finished;
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(host.withSandboxSetupLock).toHaveBeenCalledTimes(1);
  expect(host.prepareLima).toHaveBeenCalledTimes(1);
  expect(host.readIdentity).toHaveBeenCalledTimes(reads);
  continueInstall.resolve();
  await verification.promise;
  expect((await request("preparation").finished).json).toMatchObject({preparation:{state:"preparing", message: expect.stringContaining("Verifying the sandbox tools")}});
  finishVerify.resolve();
  const [lost, second, status] = await Promise.all([original.finished, joined, live]);
  expect(lost.status).toBe(0);
  expect(second.json).toMatchObject({ok:true, status:{platform:"darwin", state:"ready"}});
  expect(status.json).toEqual(second.json);
  const last = (await request("preparation").finished).json;
  expect(last).toEqual({ok:true, observation: second.json.observation, preparation:{state:"finished", status:second.json.status, finishedAt:expect.any(Number)}});
  host.readIdentity.mockRejectedValueOnce(new Error("lima_not_running"));
  const fresh = await request("status").finished;
  expect(fresh.json).toMatchObject({status:{state:"setup_required"}});
  expect((await request("preparation").finished).json).toEqual({ok:true, observation: fresh.json.observation,
    preparation:{state:"checked", status:fresh.json.status, finishedAt:expect.any(Number)}});
});

test("a failed attempt leaves a safe last result and the next confirmed retry replaces it", async () => {
  const request = await routes();
  host.readIdentity.mockRejectedValueOnce(new Error("guest_identity_invalid"));
  host.prepareLima.mockRejectedValueOnce(new Error("private injected host output"));
  const failure = (await request("setup").finished).json.status;
  expect(failure).toMatchObject({state:"setup_required"});
  const snapshot = (await request("preparation").finished).json;
  expect(snapshot).toMatchObject({preparation:{state:"finished", status:failure, finishedAt:expect.any(Number)}});
  expect(JSON.stringify(snapshot)).not.toContain("private injected host output");
  const check = (await request("status").finished).json.status;
  expect(check).toMatchObject({state:"ready"});
  const newTab = await routes();
  expect((await newTab("preparation").finished).json).toMatchObject({preparation:{state:"checked", status:check}});
  const retry = (await request("setup").finished).json.status;
  expect(retry).toMatchObject({state:"ready"});
  expect((await request("preparation").finished).json).toMatchObject({preparation:{state:"finished",status:retry}});
  expect(host.withSandboxSetupLock).toHaveBeenCalledTimes(2);
  expect(host.prepareLima).toHaveBeenCalledTimes(1);
});

test("Linux installation progress is visible during the mocked authorization and install command", async () => {
  vi.stubGlobal("process", {...process, platform: "linux", getuid: () => 1700});
  const request = await routes();
  host.readIdentity.mockRejectedValueOnce(new Error("guest_identity_invalid"));
  const entered = deferred(), finish = deferred();
  host.runHost.mockImplementation(async (_invocation, options) => {
    if (options.stage === "guest_bootstrap") { entered.resolve(); await finish.promise; return ""; }
    return options.stage === "guest_readiness" ? "ready" : "1700";
  });
  const setup = request("setup").finished;
  await entered.promise;
  expect((await request("preparation").finished).json).toMatchObject({preparation: {
    state: "preparing", message: expect.stringContaining("Installing Linux sandbox tools"),
  }});
  finish.resolve();
  expect((await setup).json).toMatchObject({status: {platform: "linux", state: "ready"}});
  expect(host.prepareLima).not.toHaveBeenCalled();
});

test("a check from idle survives refresh and a late older check cannot replace a newer observation", async () => {
  const request = await routes();
  const started = deferred(), unblock = deferred();
  host.readIdentity.mockImplementationOnce(async () => {
    started.resolve(); await unblock.promise; throw new Error("lima_not_running");
  });
  const slow = request("status").finished;
  await started.promise;
  const {status: recent, observation} = (await request("status").finished).json;
  expect(recent).toMatchObject({state:"ready"});
  unblock.resolve();
  expect((await slow).json.status).toEqual(recent);
  const newTab = await routes();
  const probes = host.readIdentity.mock.calls.length;
  expect((await newTab("preparation").finished).json).toEqual({ok:true, observation,
    preparation:{state:"checked", status:recent, finishedAt:expect.any(Number)}});
  expect(host.readIdentity).toHaveBeenCalledTimes(probes);
  expect(host.withSandboxSetupLock).not.toHaveBeenCalled();
});

test("direct checks and passive hints keep server order across tabs, including at the same timestamp", async () => {
  const tab = await routes(), otherTab = await routes();
  const now = vi.spyOn(Date, "now").mockReturnValue(1234);
  try {
    const first = (await tab("status").finished).json;
    const second = (await otherTab("status").finished).json;
    const point = first.observation as {instanceId: string; revision: number};
    expect(second.observation).toEqual({instanceId: point.instanceId, revision: point.revision + 1});
    const poll = () => tab("preparation").finished.then(reply => reply.json);
    expect(await poll()).toMatchObject({observation: second.observation, preparation: {finishedAt: 1234}});
    host.readSandboxIdentityHint.mockResolvedValue("owned");
    host.inspectSandboxHelperUpdate.mockResolvedValue(true);
    const [hint, same] = await Promise.all([poll(), poll()]);
    expect(hint.observation).toEqual({instanceId: point.instanceId, revision: point.revision + 2});
    expect(same).toEqual(hint);
    expect(await poll()).toEqual(hint);
    host.inspectSandboxHelperUpdate.mockResolvedValue(false);
    expect(await poll()).toMatchObject({observation: {instanceId: point.instanceId, revision: point.revision + 3}, preparation: {status: {state: "ready"}}});
  } finally { now.mockRestore(); }
});

test("a check started before preparation cannot publish while that setup owns the sandbox", async () => {
  const request = await routes();
  const checking = deferred(), releaseCheck = deferred(), installing = deferred(), releaseSetup = deferred();
  host.readIdentity.mockImplementationOnce(async () => {
    checking.resolve(); await releaseCheck.promise; throw new Error("guest_identity_invalid");
  }).mockRejectedValueOnce(new Error("guest_identity_invalid"));
  host.prepareLima.mockImplementation(async (_identity, _helper, report: ReportPreparation) => {
    report("lima_start"); installing.resolve(); await releaseSetup.promise;
  });
  const old = request("status").finished;
  await checking.promise;
  const setup = request("setup").finished;
  await installing.promise;
  releaseCheck.resolve();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect((await request("preparation").finished).json).toMatchObject({preparation:{state:"preparing"}});
  releaseSetup.resolve();
  const [completed, stale] = await Promise.all([setup, old]);
  expect(completed.json.status).toMatchObject({state:"ready"});
  expect(stale.json.status).toEqual(completed.json.status);
  expect((await request("preparation").finished).json).toMatchObject({preparation:{state:"finished",status:completed.json.status}});
});
