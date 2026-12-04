import { expect, test, vi } from "vitest";
// @ts-expect-error Browser JavaScript component.
import { createSandboxHostControl } from "../../web-ui/app/components/tool-sandbox-host.js";
import { createRuntimeWebClient } from "../../web-ui/app/services/runtime-web-client.js";
import { createHomeWidgetsHarness, type HomeWidgetElement } from "./support/home-widgets-harness.js";

const preference = (available: boolean, enabled: boolean) => ({ok: true, available, enabled});
const tick = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
function setup(plugins: boolean, available: boolean, supported = true, getToolSandboxPreparation?: ReturnType<typeof vi.fn>) {
  const {documentRoot, root} = createHomeWidgetsHarness();
  const client = {
    getToolSandboxHost: vi.fn(), prepareToolSandboxHost: vi.fn(), getToolSandboxPreparation,
    supportsToolSandboxAutoUpdate: () => supported,
    getToolSandboxAutoUpdate: vi.fn(async () => preference(available, false)),
    setToolSandboxAutoUpdate: vi.fn(async (enabled: boolean) => preference(available, enabled)),
  };
  const confirm = vi.fn(async () => true);
  const host = createSandboxHostControl(client, confirm, {showAutoUpdate: plugins});
  host.mount(root);
  const input = () => root.querySelector("[data-auto-update-input]") as (HomeWidgetElement & {checked: boolean});
  const change = (to: boolean) => { input().checked = to; input().dispatch("change"); };
  return {root, documentRoot, host, client, confirm, input, change};
}

test("only installed sandboxes in local Plugins show the machine preference", async () => {
  for (const [plugins, supported] of [[false, true], [true, false]]) {
    const h = setup(plugins, true, supported);
    expect(h.input()).toBeNull();
    expect(h.client.getToolSandboxAutoUpdate).not.toHaveBeenCalled();
  }
  const h = setup(true, false);
  await tick();
  expect(h.root.querySelector("[data-auto-update-row]")!.hidden).toBe(true);
  expect(h.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  expect(h.client.getToolSandboxHost).not.toHaveBeenCalled();
  h.client.getToolSandboxAutoUpdate.mockResolvedValue(preference(true, false));
  h.client.getToolSandboxHost.mockResolvedValue({status: {platform: "linux", state: "ready", message: "Ready"}});
  h.root.querySelector("[data-sandbox-check]")!.dispatch("click");
  await tick();
  expect(h.root.querySelector("[data-auto-update-row]")!.hidden).toBe(false);
  expect(h.input().checked).toBe(false);
});

test("confirmed opt-in saves immediately and reads its persisted value on return", async () => {
  const h = setup(true, true);
  await tick();
  expect(h.root.textContent).toContain("when the Runtime starts");
  h.confirm.mockResolvedValueOnce(false);
  h.change(true);
  await tick();
  expect(h.input().checked).toBe(false);
  expect(h.client.setToolSandboxAutoUpdate).not.toHaveBeenCalled();
  h.change(true);
  await tick();
  expect(h.confirm).toHaveBeenLastCalledWith(expect.stringContaining("background"), expect.objectContaining({confirmLabel: "Allow updates"}));
  expect(h.client.setToolSandboxAutoUpdate).toHaveBeenCalledExactlyOnceWith(true);
  h.client.getToolSandboxAutoUpdate.mockResolvedValue(preference(true, true));
  h.host.mount(null);
  h.host.mount(h.root);
  await tick();
  expect(h.input().checked).toBe(true);
  h.change(false);
  await tick();
  expect(h.client.setToolSandboxAutoUpdate).toHaveBeenLastCalledWith(false);
  expect(h.input().checked).toBe(false);
  expect(h.client.prepareToolSandboxHost).not.toHaveBeenCalled();
});

test("a closed view cannot grant delayed consent; ambiguous writes require a fresh read", async () => {
  const h = setup(true, true);
  await tick();
  let answer!: (accepted: boolean) => void;
  h.confirm.mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }));
  h.change(true);
  h.host.mount(null);
  h.host.mount(h.root);
  answer(true);
  await tick();
  expect(h.client.setToolSandboxAutoUpdate).not.toHaveBeenCalled();
  h.client.setToolSandboxAutoUpdate.mockRejectedValueOnce(new Error("offline"));
  h.change(true);
  await tick();
  expect(h.root.querySelector("[data-auto-update-feedback]")!.textContent).toContain("Could not confirm");
  expect(h.root.querySelector("[data-auto-update-row]")!.hidden).toBe(true);
  h.client.getToolSandboxAutoUpdate.mockResolvedValue(preference(true, true));
  h.root.querySelector("[data-auto-update-reload]")!.dispatch("click");
  await tick();
  expect(h.input().checked).toBe(true);
  expect(h.client.setToolSandboxAutoUpdate).toHaveBeenCalledTimes(1);
});

test("both requests carry the local shell and the write confirms a precise boolean", async () => {
  const fetchImpl = vi.fn(async () => new Response(JSON.stringify(preference(true, true))));
  const client = createRuntimeWebClient({getConfig: () => ({backend: "runtime"}), getEnvironmentId: () => "dev",
    fetchImpl, origin: "http://localhost"});
  vi.stubGlobal("document", {querySelector: () => ({content: "local-shell"})});
  try {
    await client.getToolSandboxAutoUpdate();
    await client.setToolSandboxAutoUpdate(true);
    expect(fetchImpl.mock.calls).toMatchObject([
      ["/web-api/runtime/tool-sandbox/auto-update", {method: "GET", mode: "same-origin", headers: {"x-abot-review-shell": "local-shell"}}],
      ["/web-api/runtime/tool-sandbox/auto-update", {method: "PUT", mode: "same-origin", headers: {"x-abot-review-shell": "local-shell"}, body: '{"confirmed":true,"enabled":true}'}],
    ]);
  } finally { vi.unstubAllGlobals(); }
});

test("Plugins follows the scheduled opt-in update passively, then stops checking", async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValue({preparation: {state: "idle"}});
  const h = setup(true, true, true, read);
  try {
    await tick();
    h.change(true);
    await tick();
    read.mockResolvedValue({preparation: {state: "preparing", operation: "update", message: "Checking tools"}});
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.root.querySelector("[data-sandbox-state]")!.textContent).toBe("Updating…");
    read.mockResolvedValue({preparation: {state: "finished", operation: "update", finishedAt: 100,
      status: {platform: "darwin", state: "ready", message: "Ready"}}});
    await vi.advanceTimersByTimeAsync(1500);
    expect(h.root.querySelector("[data-sandbox-state]")!.textContent).toBe("Ready");
    const calls = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(read).toHaveBeenCalledTimes(calls);
    expect(h.client.getToolSandboxHost).not.toHaveBeenCalled();
    expect(h.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  } finally { h.host.mount(null); vi.useRealTimers(); }
});

test("an expired local app grant prompts a page refresh", async () => {
  const h = setup(true, true);
  await tick();
  h.client.setToolSandboxAutoUpdate.mockRejectedValueOnce({code: "local_request_required"});
  h.change(true);
  await tick();
  expect(h.root.querySelector("[data-auto-update-feedback]")!.textContent).toContain("Refresh ABot on this computer");
  expect(h.root.querySelector("[data-auto-update-reload]")!.hidden).toBe(true);
});
