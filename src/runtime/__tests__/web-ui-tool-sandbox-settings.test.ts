import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only JavaScript module.
import { createSandboxHostControl } from "../../web-ui/app/components/tool-sandbox-host.js";
import { ContextElement } from "./support/composer-context-window-dom.js";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";

function fixture(getToolSandboxPreparation?: ReturnType<typeof vi.fn>) {
  const nodes = new Map(["state", "detail", "prepare", "guide", "check"].map(name => [name, new ContextElement("span")]));
  const document = Object.assign(new EventTarget(), {hidden: false});
  const root = {
    ownerDocument: document, isConnected: true, innerHTML: "", closest: vi.fn(() => null),
    querySelector(selector: string) { return nodes.get(selector.slice("[data-sandbox-".length, -1)); },
  };
  const node = (name: string) => nodes.get(name)!;
  const client = { getToolSandboxHost: vi.fn(), prepareToolSandboxHost: vi.fn(), updateToolSandboxHost: vi.fn(), getToolSandboxPreparation };
  const confirm = vi.fn();
  const host = createSandboxHostControl(client, confirm);
  host.mount(root);
  function pageHidden(hidden: boolean) {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  }
  return {node, client, confirm, host, root, pageHidden, click: (name: string) => node(name).dispatch("click", {})};
}
const needsSetup = {platform: "darwin", state: "setup_required", message: "The private guest is stopped."};
const ready = {platform: "darwin", state: "ready", message: "Ready"};

test("updating sends the local app shell only on its same-origin update request", async () => {
  const fetchImpl = vi.fn().mockResolvedValue(new Response(JSON.stringify({status: ready})));
  const client = createRuntimeWebClient({getConfig: () => ({backend:"runtime"}), getEnvironmentId: () => "dev",
    origin: "http://localhost", fetchImpl});
  const querySelector = vi.fn();
  vi.stubGlobal("document", {querySelector});
  try {
    expect(() => client.updateToolSandboxHost()).toThrow("Refresh ABot");
    expect(fetchImpl).not.toHaveBeenCalled();
    querySelector.mockReturnValue({content:"local-shell"});
    await client.updateToolSandboxHost();
    expect(fetchImpl).toHaveBeenCalledWith("/web-api/runtime/tool-sandbox/update", {
      method:"POST", mode:"same-origin", redirect:"error", headers:{"content-type":"application/json", "x-abot-review-shell":"local-shell"},
      body:JSON.stringify({confirmed:true}),
    });
  } finally { vi.unstubAllGlobals(); }
});

test("checks on demand and prepares the machine only after explicit confirmation", async () => {
  const f = fixture();
  f.host.mount(f.root);
  expect(f.client.getToolSandboxHost).not.toHaveBeenCalled();
  expect(f.node("state").textContent).toBe("Not checked");
  expect(f.node("prepare").hidden).toBe(true);
  f.client.getToolSandboxHost.mockResolvedValue({status: needsSetup});
  f.click("check"); f.click("check");
  expect(f.node("state").textContent).toBe("Checking…");
  await vi.waitFor(() => expect(f.node("prepare").hidden).toBe(false));
  expect(f.client.getToolSandboxHost).toHaveBeenCalledOnce();
  expect(f.node("detail").textContent).toBe(needsSetup.message);
  f.confirm.mockResolvedValueOnce(false);
  f.click("prepare");
  await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledOnce());
  expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  f.confirm.mockResolvedValueOnce(true);
  f.client.prepareToolSandboxHost.mockResolvedValue({status: ready});
  f.click("prepare");
  await vi.waitFor(() => expect(f.node("state").textContent).toBe("Ready"));
  expect(f.client.prepareToolSandboxHost).toHaveBeenCalledOnce();
  expect(f.node("prepare").hidden).toBe(true);
  expect(f.node("detail").hidden).toBe(true);
  f.host.mount(null);
  f.host.mount(f.root);
  expect(f.client.getToolSandboxHost).toHaveBeenCalledOnce();
});

test.each([
  {platform: "linux", windowsSandboxFromWsl: true, target: /ABot-Sandbox distribution on Windows/, runtime: /saves a private copy of Node\.js for Windows from ABot Companion when available, or downloads and verifies a copy from nodejs\.org/},
  {platform: "linux", target: /Linux/, runtime: /systemd/},
  {platform: "darwin", target: /Lima/, runtime: /private Linux VM/},
])("Prepare displays the selected host and cancellation leaves setup idle ($platform, $target)", async ({target, runtime, ...host}) => {
  const f = fixture();
  f.client.getToolSandboxHost.mockResolvedValue({status: {...needsSetup, ...host}});
  f.click("check");
  await vi.waitFor(() => expect(f.node("prepare").hidden).toBe(false));
  f.confirm.mockResolvedValueOnce(false);
  f.click("prepare");
  await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledOnce());
  expect(f.confirm.mock.calls[0][0]).toMatch(target);
  expect(f.confirm.mock.calls[0][0]).toMatch(runtime);
  expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  f.confirm.mockResolvedValueOnce(true);
  f.client.prepareToolSandboxHost.mockResolvedValue({status: {...ready, ...host}});
  f.click("prepare");
  await vi.waitFor(() => expect(f.node("state").textContent).toBe("Ready"));
  expect(f.client.prepareToolSandboxHost).toHaveBeenCalledOnce();
});

test("shows a failed check or missing WSL prerequisite beside its recovery action", async () => {
  const f = fixture();
  f.client.getToolSandboxHost.mockRejectedValueOnce(new Error("network"));
  f.click("check");
  await vi.waitFor(() => expect(f.node("detail").textContent).toContain("Open ABot locally"));
  expect(f.node("prepare").hidden).toBe(true);
  f.client.getToolSandboxHost.mockResolvedValue({status: {
    platform: "win32", state: "setup_required", message: "Install WSL 2 and restart Windows.", wslInstallGuide: true,
  }});
  f.click("check");
  await vi.waitFor(() => expect(f.node("guide").hidden).toBe(false));
  expect(f.node("prepare").hidden).toBe(true);
  expect(f.node("check").textContent).toBe("Check again");
  expect(f.node("detail").textContent).toContain("restart Windows");
});

test("leaving during confirmation cancels setup without probing the closed view", async () => {
  const f = fixture();
  f.client.getToolSandboxHost.mockResolvedValue({status: needsSetup});
  f.click("check");
  await vi.waitFor(() => expect(f.node("prepare").hidden).toBe(false));
  let approve!: (choice: boolean) => void;
  f.confirm.mockReturnValue(new Promise<boolean>(resolve => { approve = resolve; }));
  f.click("prepare");
  f.host.mount(null);
  approve(true);
  await Promise.resolve();
  expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
});

test("an ambiguous setup result requires checking again before retrying", async () => {
  const f = fixture();
  f.client.getToolSandboxHost.mockResolvedValueOnce({status: needsSetup}).mockResolvedValueOnce({status: ready});
  f.click("check");
  await vi.waitFor(() => expect(f.node("prepare").hidden).toBe(false));
  f.confirm.mockResolvedValue(true);
  f.client.prepareToolSandboxHost.mockResolvedValue({});
  f.click("prepare");
  await vi.waitFor(() => expect(f.node("detail").textContent).toContain("Setup could not be confirmed"));
  expect(f.node("prepare").hidden).toBe(true);
  f.click("check");
  await vi.waitFor(() => expect(f.node("state").textContent).toBe("Ready"));
  expect(f.client.prepareToolSandboxHost).toHaveBeenCalledOnce();
});

test("an incomplete preparation shows its specific cause alongside Retry setup", async () => {
  const f = fixture();
  f.client.getToolSandboxHost.mockResolvedValue({status: needsSetup});
  f.click("check");
  await vi.waitFor(() => expect(f.node("prepare").hidden).toBe(false));
  f.confirm.mockResolvedValue(true);
  const detail = "Sandbox preparation stopped while creating the private Lima VM (exit 1).";
  f.client.prepareToolSandboxHost.mockResolvedValueOnce({status: {...needsSetup, message: detail}})
    .mockResolvedValueOnce({status: ready});
  f.click("prepare");
  await vi.waitFor(() => expect(f.node("state").textContent).toBe("Setup incomplete"));
  expect(f.node("detail").textContent).toBe(detail);
  expect(f.node("prepare").textContent).toBe("Retry setup");
  f.click("prepare");
  await vi.waitFor(() => expect(f.node("state").textContent).toBe("Ready"));
  expect(f.confirm).toHaveBeenCalledTimes(2);
});

const idle = {ok: true, preparation: {state: "idle"}};
const running = (message: string) => ({ok: true, preparation: {state: "preparing", message}});
const finished = (status: typeof needsSetup, finishedAt = Date.now()) => ({ok: true, preparation: {state: "finished", status, finishedAt}});
const checked = (status: typeof needsSetup, finishedAt = Date.now()) => ({ok: true, preparation: {state: "checked", status, finishedAt}});
function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
}

describe("preparation progress", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());
  const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

  test("an unchecked WSL target can be prepared directly after confirmation", async () => {
    const read = vi.fn().mockResolvedValue({preparation: {state: "idle", windowsSandboxFromWsl: true}});
    const f = fixture(read);
    await tick();
    expect(f.node("state").textContent).toBe("Not checked");
    expect(f.node("prepare").hidden).toBe(false);
    expect(f.node("prepare").textContent).toBe("Prepare sandbox");
    expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();

    f.confirm.mockResolvedValueOnce(false);
    f.click("prepare"); await tick();
    expect(f.confirm).toHaveBeenCalledWith(expect.stringContaining("ABot-Sandbox distribution on Windows"),
      expect.objectContaining({confirmLabel: "Prepare sandbox"}));
    expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
    expect(f.node("state").textContent).toBe("Not checked");

    f.confirm.mockResolvedValueOnce(true);
    f.client.prepareToolSandboxHost.mockResolvedValue({status: {...ready, platform: "linux", windowsSandboxFromWsl: true}});
    f.click("prepare"); await tick();
    expect(f.client.prepareToolSandboxHost).toHaveBeenCalledOnce();
    expect(f.client.getToolSandboxHost).not.toHaveBeenCalled();
    expect(f.client.updateToolSandboxHost).not.toHaveBeenCalled();
    expect(f.node("state").textContent).toBe("Ready");
    expect(f.node("prepare").hidden).toBe(true);
    f.host.mount(null);
  });

  test("a fresh idle snapshot without a known Windows target still requires Check setup", async () => {
    const read = vi.fn().mockResolvedValueOnce({preparation: {state: "idle", windowsSandboxFromWsl: true}})
      .mockResolvedValue(idle);
    const f = fixture(read);
    await tick();
    expect(f.node("prepare").hidden).toBe(false);
    f.host.mount(null); f.host.mount(f.root); await tick();
    expect(f.node("state").textContent).toBe("Not checked");
    expect(f.node("prepare").hidden).toBe(true);
    f.click("prepare"); await tick();
    expect(f.confirm).not.toHaveBeenCalled();
    expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
    f.host.mount(null);
  });

  test("opening settings offers the detected update; only a confirmed click updates the existing sandbox", async () => {
    const update = {...needsSetup, updateAvailable: true, message: "A new command helper is available."};
    const read = vi.fn().mockResolvedValue(checked(update, 100));
    const f = fixture(read);
    await tick();
    expect(f.node("state").textContent).toBe("Update available");
    expect(f.node("prepare").textContent).toBe("Update sandbox");
    expect(f.node("prepare").hidden).toBe(false);
    expect(f.client.getToolSandboxHost).not.toHaveBeenCalled();
    f.confirm.mockResolvedValueOnce(false); f.click("prepare"); await tick();
    expect(f.confirm).toHaveBeenCalledWith(expect.stringContaining("existing sandbox"), expect.objectContaining({confirmLabel: "Update sandbox"}));
    expect(f.client.updateToolSandboxHost).not.toHaveBeenCalled();
    f.confirm.mockResolvedValue(true);
    const pending = deferred<unknown>();
    f.client.updateToolSandboxHost.mockReturnValue(pending.promise);
    f.click("prepare"); await tick();
    expect(f.node("state").textContent).toBe("Updating…");
    f.click("prepare"); await tick();
    expect(f.client.updateToolSandboxHost).toHaveBeenCalledOnce();
    pending.resolve({status: {...update, message: "The sandbox is busy."}}); await tick();
    expect(f.node("state").textContent).toBe("Update incomplete");
    expect(f.node("detail").textContent).toBe("The sandbox is busy.");
    expect(f.node("prepare").textContent).toBe("Retry update");
    f.client.updateToolSandboxHost.mockResolvedValue({status: ready}); f.click("prepare"); await tick();
    expect(f.node("state").textContent).toBe("Ready");
    expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  });

  test("a refresh follows an active update to completion while setup and guest checks stay idle", async () => {
    const read = vi.fn().mockResolvedValueOnce({preparation: {state: "preparing", operation: "update", message: "Updating command helper."}})
      .mockResolvedValue({preparation: {state: "finished", operation: "update", finishedAt: 200, status: ready}});
    const f = fixture(read); await tick();
    expect(f.node("state").textContent).toBe("Updating…");
    expect(f.node("detail").textContent).toBe("Updating command helper.");
    expect(f.node("check").disabled).toBe(true);
    await tick(1500);
    expect(f.node("state").textContent).toBe("Ready");
    f.host.mount(null);
    const refreshed = fixture(read); await tick();
    expect(refreshed.node("state").textContent).toBe("Ready at last update");
    expect(refreshed.node("prepare").hidden).toBe(true);
    for (const view of [f, refreshed]) {
      expect(view.client.prepareToolSandboxHost).not.toHaveBeenCalled();
      expect(view.client.updateToolSandboxHost).not.toHaveBeenCalled();
      expect(view.client.getToolSandboxHost).not.toHaveBeenCalled();
    }
  });

  test("an expired app shell asks for a refresh and cannot fall back to installing", async () => {
    const update = {...needsSetup, updateAvailable:true};
    const f = fixture(vi.fn().mockResolvedValue(checked(update, 100)));
    f.confirm.mockResolvedValue(true);
    f.client.updateToolSandboxHost.mockRejectedValue({code:"local_request_required"});
    await tick(); f.click("prepare"); await tick();
    expect(f.node("detail").textContent).toContain("Refresh ABot on this computer");
    expect(f.node("prepare").hidden).toBe(true);
    f.click("prepare"); await tick();
    expect(f.client.updateToolSandboxHost).toHaveBeenCalledOnce();
    expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  });

  test("a refreshed view follows the active operation to completion, without readiness checks or setup requests", async () => {
    const read = vi.fn().mockResolvedValueOnce(running("Downloading the verified image"))
      .mockResolvedValueOnce(running("Starting the private guest")).mockResolvedValueOnce(finished(ready));
    const f = fixture(read);
    f.click("check"); f.click("prepare");
    await tick();
    expect(f.node("state").textContent).toBe("Preparing…");
    expect(f.node("detail").textContent).toBe("Downloading the verified image");
    expect(f.node("check").disabled).toBe(true);
    f.click("check"); f.click("prepare");
    await tick(1500);
    expect(f.node("detail").textContent).toBe("Starting the private guest");
    await tick(1500);
    expect(f.node("state").textContent).toBe("Ready");
    expect(f.node("check").disabled).toBe(false);
    await tick(9000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
    expect(f.client.getToolSandboxHost).not.toHaveBeenCalled();
  });

  test("the original POST shows real stages and reconnects if both a poll and the submission response are lost", async () => {
    const read = vi.fn().mockResolvedValueOnce(idle).mockResolvedValueOnce(running("Creating the guest"))
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(running("Preparing storage"))
      .mockResolvedValueOnce(finished(needsSetup));
    const f = fixture(read), post = deferred<unknown>();
    await tick();
    f.client.getToolSandboxHost.mockResolvedValue({status: needsSetup});
    f.click("check"); await tick();
    f.confirm.mockResolvedValue(true);
    f.client.prepareToolSandboxHost.mockReturnValue(post.promise);
    f.click("prepare"); await tick();
    expect(f.node("detail").textContent).toBe("Creating the guest");
    await tick(1500);
    expect(f.node("detail").textContent).toContain("Reconnecting");
    f.click("prepare"); f.click("check");
    post.reject(new Error("connection lost")); await tick();
    expect(f.node("detail").textContent).toBe("Preparing storage");
    await tick(1500);
    expect(f.node("state").textContent).toBe("Setup incomplete");
    expect(f.node("prepare").textContent).toBe("Retry setup");
    expect(f.node("prepare").disabled).toBe(false);
    expect(f.node("detail").textContent).toBe(needsSetup.message);
    expect(f.confirm).toHaveBeenCalledOnce();
    expect(f.client.prepareToolSandboxHost).toHaveBeenCalledOnce();
    expect(f.client.getToolSandboxHost).toHaveBeenCalledOnce();
  });

  test("a cached completion is historical, and cannot roll back a newer manual readiness check", async () => {
    const read = vi.fn().mockResolvedValue(finished(ready, 1234));
    const f = fixture(read);
    await tick();
    expect(f.node("state").textContent).toBe("Last setup succeeded");
    f.client.getToolSandboxHost.mockResolvedValue({status: needsSetup});
    f.click("check"); await tick();
    expect(f.node("state").textContent).toBe("Setup needed");
    f.host.mount(null); f.host.mount(f.root); await tick();
    expect(f.node("state").textContent).toBe("Setup needed at last check");
    expect(f.node("detail").textContent).toBe(needsSetup.message);
    expect(f.client.getToolSandboxHost).toHaveBeenCalledOnce();
  });

  test.each([0, 9_000_000])("another tab's newer result wins at the same server timestamp (browser clock %d)", async browserNow => {
    vi.setSystemTime(browserNow);
    const point = (revision: number) => ({instanceId: "runtime-A", revision});
    const first = {...checked(needsSetup, 1234), observation: point(1)};
    let saved = first;
    const read = vi.fn(async () => saved);
    const a = fixture(read), b = fixture(read);
    await tick();
    a.client.getToolSandboxHost.mockResolvedValue({status: ready, observation: point(2)});
    a.click("check"); await tick();
    expect(a.node("state").textContent).toBe("Ready");
    const newer = {...checked(needsSetup, 1234), observation: point(3)};
    b.client.getToolSandboxHost.mockImplementation(async () => {
      saved = newer;
      return {status: needsSetup, observation: newer.observation};
    });
    b.click("check"); await tick();
    a.host.mount(null); a.host.mount(a.root); await tick();
    expect(a.node("state").textContent).toBe("Setup needed at last check");
    saved = {...finished(ready, 9999), observation: point(2)};
    a.pageHidden(true); a.pageHidden(false); await tick();
    expect(a.node("detail").textContent).toBe(needsSetup.message);
  });

  test("a restart clears earlier readiness and a delayed prior-server POST cannot restore it", async () => {
    const old = (revision: number) => ({instanceId: "old-runtime", revision});
    const fresh = {instanceId: "new-runtime", revision: 0};
    const read = vi.fn().mockResolvedValueOnce({...checked(needsSetup, 100), observation: old(10)})
      .mockResolvedValueOnce({...running("Preparing"), observation: old(11)})
      .mockResolvedValueOnce({...idle, observation: fresh})
      .mockResolvedValue({...finished(ready, 9999), observation: old(20)});
    const f = fixture(read), post = deferred<unknown>(); await tick();
    f.confirm.mockResolvedValue(true);
    f.client.prepareToolSandboxHost.mockReturnValue(post.promise);
    f.click("prepare"); await tick();
    expect(f.node("state").textContent).toBe("Preparing…");
    await tick(1500);
    expect(f.node("state").textContent).toBe("Check needed");
    post.resolve({status: ready, observation: old(12)}); await tick();
    f.host.mount(null); f.host.mount(f.root); await tick();
    expect(f.node("state").textContent).toBe("Check needed");
    expect(f.node("prepare").hidden).toBe(true);
  });

  test("returning to a restarted server clears a check still in flight on the old server", async () => {
    const old = (revision: number) => ({instanceId: "first-runtime", revision});
    const read = vi.fn().mockResolvedValueOnce({...checked(ready, 100), observation: old(3)})
      .mockResolvedValue({...idle, observation: {instanceId: "second-runtime", revision: 0}});
    const f = fixture(read), check = deferred<unknown>(); await tick();
    f.client.getToolSandboxHost.mockReturnValue(check.promise);
    f.click("check"); await tick();
    f.pageHidden(true); f.pageHidden(false); await tick();
    expect(f.node("state").textContent).toBe("Not checked");
    check.resolve({status: ready, observation: old(4)}); await tick();
    expect(f.node("state").textContent).toBe("Not checked");
  });

  test("a hard reload after a failed setup and successful manual check shows the latest check, without retrying setup", async () => {
    let saved = finished(needsSetup, 100);
    const read = vi.fn(async () => saved);
    const first = fixture(read); await tick();
    expect(first.node("state").textContent).toBe("Last setup incomplete");
    first.client.getToolSandboxHost.mockImplementation(async () => {
      saved = checked(ready);
      return {status: ready};
    });
    first.click("check"); await tick();
    expect(first.node("state").textContent).toBe("Ready");
    first.host.mount(null);
    const fresh = fixture(read); await tick();
    expect(fresh.node("state").textContent).toBe("Ready at last check");
    expect(fresh.node("prepare").hidden).toBe(true);
    expect(fresh.node("check").disabled).toBe(false);
    await tick(5000);
    expect(read).toHaveBeenCalledTimes(2);
    expect(fresh.client.getToolSandboxHost).not.toHaveBeenCalled();
    expect(fresh.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  });

  test("the cached check preceding a new POST cannot end the pending request or overwrite its newer result", async () => {
    const read = vi.fn().mockResolvedValueOnce(finished(needsSetup, 100)).mockResolvedValue(checked(needsSetup, 200));
    const post = deferred<unknown>(), f = fixture(read); await tick();
    f.client.getToolSandboxHost.mockResolvedValue({status: needsSetup});
    f.click("check"); await tick();
    f.confirm.mockResolvedValue(true);
    f.client.prepareToolSandboxHost.mockReturnValue(post.promise);
    f.click("prepare"); await tick(1500);
    expect(f.node("state").textContent).toBe("Preparing…");
    expect(f.node("check").disabled).toBe(true);
    post.resolve({status: ready}); await tick();
    expect(f.node("state").textContent).toBe("Ready");
    f.host.mount(null); f.host.mount(f.root); await tick();
    expect(f.node("state").textContent).toBe("Last setup succeeded");
    expect(f.node("prepare").hidden).toBe(true);
  });

  test("stops reads in hidden, disconnected or unmounted views and discards delayed snapshots", async () => {
    const stale = deferred<unknown>();
    const read = vi.fn().mockReturnValueOnce(stale.promise).mockResolvedValue(running("Current stage"));
    const f = fixture(read);
    f.pageHidden(true); await tick(9000);
    expect(read).toHaveBeenCalledOnce();
    f.pageHidden(false); await tick();
    stale.resolve(finished(ready)); await tick();
    expect(f.node("detail").textContent).toBe("Current stage");
    f.root.isConnected = false; await tick(3000);
    expect(read).toHaveBeenCalledTimes(2);
    f.host.mount(null); f.root.isConnected = true;
    read.mockResolvedValue(finished(needsSetup));
    f.host.mount(f.root); await tick();
    expect(f.node("state").textContent).toBe("Last setup incomplete");
    expect(f.node("prepare").disabled).toBe(false);
    f.host.mount(null); f.pageHidden(true); f.pageHidden(false); await tick(9000);
    expect(read).toHaveBeenCalledTimes(3);
  });

  test("a superseded POST cannot overwrite a manual check after the preparation snapshot completed", async () => {
    const read = vi.fn().mockResolvedValueOnce(idle).mockResolvedValueOnce(running("Check packages")).mockResolvedValueOnce(finished(ready));
    const f = fixture(read), post = deferred<unknown>();
    await tick();
    f.client.getToolSandboxHost.mockResolvedValue({status: needsSetup});
    f.click("check"); await tick();
    f.confirm.mockResolvedValue(true);
    f.client.prepareToolSandboxHost.mockReturnValue(post.promise);
    f.click("prepare"); await tick(1500);
    expect(f.node("state").textContent).toBe("Ready");
    f.click("check"); await tick();
    post.resolve({status: ready}); await tick();
    expect(f.node("state").textContent).toBe("Setup needed");
  });

  test("a failed POST cannot reuse the prior finished setup to authorize a retry", async () => {
    const read = vi.fn().mockResolvedValue(finished(needsSetup, 1234));
    const f = fixture(read); await tick();
    f.confirm.mockResolvedValue(true);
    f.client.prepareToolSandboxHost.mockRejectedValue(new Error("unconfirmed"));
    f.click("prepare"); await tick();
    expect(f.node("state").textContent).toBe("Check needed");
    expect(f.node("prepare").hidden).toBe(true);
    expect(f.node("check").disabled).toBe(false);
    await tick(5000);
    expect(read).toHaveBeenCalledTimes(3);
    expect(f.client.prepareToolSandboxHost).toHaveBeenCalledOnce();
  });
});
