import { afterEach, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only JavaScript module.
import { createSandboxHostControl } from "../../web-ui/app/components/tool-sandbox-host.js";
import { ContextElement } from "./support/composer-context-window-dom.js";

const disposers: Array<() => void> = [];
afterEach(() => disposers.splice(0).forEach(dispose => dispose()));
const unavailable = {
  platform: "linux", state: "unavailable",
  message: "Sandbox setup is not supported in Docker yet. Support is planned for a future release.",
};

function containerControl(getToolSandboxPreparation?: ReturnType<typeof vi.fn>) {
  const nodes = new Map(["state", "detail", "prepare", "guide", "check"]
    .map(name => [name, new ContextElement("button")]));
  const root = {
    ownerDocument: Object.assign(new EventTarget(), { hidden: false }),
    isConnected: true, innerHTML: "", closest: () => null,
    querySelector(selector: string) { return nodes.get(selector.slice("[data-sandbox-".length, -1)); },
  };
  const client = {
    getToolSandboxHost: vi.fn(), prepareToolSandboxHost: vi.fn(),
    updateToolSandboxHost: vi.fn(), getToolSandboxPreparation,
  };
  const confirm = vi.fn().mockResolvedValue(true);
  const host = createSandboxHostControl(client, confirm);
  host.mount(root);
  disposers.push(() => host.mount(null));
  const node = (name: string) => nodes.get(name)!;
  return { client, confirm, node, click: (name: string) => node(name).dispatch("click") };
}

async function expectUnavailableInstall(f: ReturnType<typeof containerControl>) {
  await vi.waitFor(() => expect(f.node("state").dataset.state).toBe("unavailable"));
  expect(f.node("prepare").hidden).toBe(false);
  expect(f.node("prepare").disabled).toBe(true);
  expect(f.node("detail").hidden).toBe(false);
  expect(f.node("detail").textContent).toBe(unavailable.message);
  f.click("prepare");
  await Promise.resolve();
  // Programmatic events must not bypass the unavailable host decision.
  f.node("prepare").disabled = false;
  f.click("prepare");
  await Promise.resolve();
  expect(f.node("prepare").disabled).toBe(true);
  expect(f.confirm).not.toHaveBeenCalled();
  expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  expect(f.client.updateToolSandboxHost).not.toHaveBeenCalled();
}

test.each(["checked", "finished"])("passive %s container status exposes a disabled install action", async state => {
  const read = vi.fn().mockResolvedValue({
    preparation: { state, status: unavailable, finishedAt: 100, operation: "prepare" },
    observation: { instanceId: "container-runtime", revision: 1 },
  });
  const f = containerControl(read);
  await expectUnavailableInstall(f);
  expect(read).toHaveBeenCalledOnce();
  expect(f.client.getToolSandboxHost).not.toHaveBeenCalled();
});

test("a fresh check replaces prior setup eligibility with the container support message", async () => {
  const f = containerControl();
  f.client.getToolSandboxHost.mockResolvedValueOnce({
    status: { platform: "linux", state: "setup_required", message: "Prepare the host." },
  }).mockResolvedValueOnce({ status: unavailable });
  f.click("check");
  await vi.waitFor(() => expect(f.node("prepare").disabled).toBe(false));
  f.click("check");
  await expectUnavailableInstall(f);
  expect(f.client.getToolSandboxHost).toHaveBeenCalledTimes(2);
});

test("unavailable status cannot use an update flag to authorize an installation", async () => {
  const f = containerControl();
  f.client.getToolSandboxHost.mockResolvedValue({
    status: { ...unavailable, updateAvailable: true },
  });
  f.click("check");
  await expectUnavailableInstall(f);
});

test.each(["linux", "darwin", "win32"])("supported %s setup still requires confirmation and invokes its existing action", async platform => {
  const f = containerControl();
  f.client.getToolSandboxHost.mockResolvedValue({
    status: { platform, state: "setup_required", message: "Prepare this supported host." },
  });
  f.client.prepareToolSandboxHost.mockResolvedValue({
    status: { platform, state: "ready", message: "Ready" },
  });
  f.click("check");
  await vi.waitFor(() => expect(f.node("prepare").disabled).toBe(false));
  expect(f.node("prepare").hidden).toBe(false);
  f.confirm.mockResolvedValueOnce(false);
  f.click("prepare");
  await vi.waitFor(() => expect(f.confirm).toHaveBeenCalledOnce());
  expect(f.client.prepareToolSandboxHost).not.toHaveBeenCalled();
  f.click("prepare");
  await vi.waitFor(() => expect(f.node("state").dataset.state).toBe("ready"));
  expect(f.confirm).toHaveBeenCalledTimes(2);
  expect(f.client.prepareToolSandboxHost).toHaveBeenCalledOnce();
  expect(f.client.updateToolSandboxHost).not.toHaveBeenCalled();
});
