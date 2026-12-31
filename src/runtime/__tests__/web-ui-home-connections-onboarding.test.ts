import { afterEach, expect, test, vi } from "vitest";
import type { SandboxHostPreparation, SandboxHostStatus } from "../command-sandbox/host/readiness.js";
// @ts-expect-error Browser composition has no declaration surface.
import { createDashboardFeature } from "../../web-ui/app/dashboard-feature.js";
// @ts-expect-error Browser-only extension loader.
import * as pluginHome from "../../web-ui/app/components/dashboard/plugin-home.js";
// @ts-expect-error Bundled browser module.
import { mountHome as mountGmail } from "../../../plugins/gmail/home-ui/feature.js";
// @ts-expect-error Bundled browser module.
import { mountHome as mountCalendar } from "../../../plugins/google-calendar/home-ui/feature.js";
import { createHomeWidgetsHarness, type HomeWidgetElement } from "./support/home-widgets-harness.js";

const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).reverse().forEach(dispose => dispose());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const server = (phase = "ready") => ({
  phase, configured: true, supported: true, busy: false, installation: "installed", ownsProcess: true,
  revision: "a".repeat(32), models: [],
  settings: { startup: "manual", port: 8080, sleepIdleSeconds: 60, maxLoadedModels: 2,
    models: [], embedding: null },
});
async function settle() { for (let index = 0; index < 20; index++) await Promise.resolve(); }

function sandboxSnapshot(enabled: boolean | null, preparation: SandboxHostPreparation) {
  return { ok: true, enabled, preparation };
}
function observed(state: SandboxHostStatus["state"], source: "finished" | "checked" = "checked", updateAvailable = false): SandboxHostPreparation {
  return { state: source, status: { platform: "linux", state, message: "", ...(updateAvailable && { updateAvailable: true }) }, finishedAt: 100 };
}
function deferredSandboxSnapshot() {
  let resolve!: (response: ReturnType<typeof sandboxSnapshot>) => void;
  const promise = new Promise<ReturnType<typeof sandboxSnapshot>>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(initialReady = false, width = 1600, llamaProfile = "") {
  vi.useFakeTimers();
  const h = createHomeWidgetsHarness(width);
  Object.assign(h.documentRoot, { visibilityState: "visible" });
  vi.stubGlobal("document", h.documentRoot);
  let ready = initialReady;
  let environment = "dev";
  let workspace = "home", revision = 0;
  const activate = vi.fn(() => { workspace = "plugins"; revision++; return true; });
  const prepare = vi.fn(async (_workspace: string, _options: {focus: boolean}) => activate);
  const focusSandboxSettings = vi.fn((_current: () => boolean) => {});
  const client = {
    supportsSchedules: () => false, supportsAutomations: () => false,
    supportsToolApprovals: () => false, supportsInformationBasket: () => false,
    getManagedLlamaServer: vi.fn(async (_environment: string) => ({ server: server() })),
    managedLlamaServerAction: vi.fn(),
    getSocketConnection: vi.fn(async () => ({ connection: { state: "not_configured", localEnvironmentId: "dev" } })),
    getToolSandboxHome: vi.fn(async (_environment: string) => sandboxSnapshot(true, observed("ready"))),
    getToolSandboxHost: vi.fn(), prepareToolSandboxHost: vi.fn(),
  };
  const feature = createDashboardFeature({
    dom: { homeDashboardRoot: h.root, modelSelect: { value: "model",
      selectedOptions: [{ value: "model", textContent: llamaProfile, dataset: {} }] } },
    state: { sessions: [], config: { backend: "runtime" },
      modelProfiles: llamaProfile ? [{ id: "model", provider: "llamacpp" }] : [] }, client,
    shell: { activeWorkspace: () => workspace, navigationRevision: () => revision, prepareWorkspaceActivation: prepare,
      activateWorkspace: vi.fn(), showToast: vi.fn(), setSessionsDrawerOpen: vi.fn() },
    schedules: { createJob: vi.fn() }, selectedEnvironmentId: () => environment,
    loadSessions: vi.fn(async () => {}), openSession: vi.fn(), isComposerAvailable: () => ready, focusSandboxSettings,
  });
  disposers.push(() => { feature.setActive(false); feature.compactWidgets.dispose(); });
  const node = (selector: string) => h.root.querySelector(selector) as HomeWidgetElement;
  const panel = node("[data-home-llama]");
  const button = panel.querySelector("button") as HomeWidgetElement;
  const sandbox = node("[data-home-sandbox]");
  return {
    ...h, feature, client, panel, button, sandbox, prepare, activate, focusSandboxSettings,
    navigate(to: string) { workspace = to; revision++; },
    sandboxStatus: () => sandbox.querySelector("[data-connection-status]")!,
    connections: node(".home-connections"), setup: node("[data-dashboard-setup]"),
    status: () => button.querySelector("[data-connection-status]")!.textContent,
    llamaDialog: () => h.documentRoot.body.querySelector(".llama-server-dialog") as HomeWidgetElement | null,
    async start() { feature.setActive(true); feature.setReady(); await settle(); },
    async setReady(value: boolean) { ready = value; feature.runtimeAvailabilityChanged(); await settle(); },
    async setEnvironment(value: string) { environment = value; feature.environmentChanged(); await settle(); },
    async open() { button.focus(); button.dispatch("click"); await settle(); },
  };
}

test("Home distinguishes the selected llama.cpp chat profile from the optional managed server", async () => {
  const h = fixture(true, 1600, "Other <profile>");
  h.client.getManagedLlamaServer.mockResolvedValue({ server: {
    ...server("stopped"), configured: false, ownsProcess: false,
  } });
  await h.start();
  expect(h.button.getAttribute("title")).toContain("ABot-managed llama.cpp");
  expect(h.status()).toBe("Optional");
  await h.open();
  expect(h.llamaDialog()!.textContent).toContain("Other <profile>");
  expect(h.llamaDialog()!.textContent).toContain("External llama.cpp connections work independently.");
  expect(h.client.managedLlamaServerAction).not.toHaveBeenCalled();
});

test("llama Home access follows onboarding readiness and closes its popup on re-entry", async () => {
  const h = fixture();
  await h.start();
  expect(h.setup.hidden).toBe(false);
  expect(h.panel.hidden).toBe(true);
  expect(h.client.getManagedLlamaServer).not.toHaveBeenCalled();
  await h.open();
  expect(h.llamaDialog()?.open).not.toBe(true);
  expect(h.client.getManagedLlamaServer).not.toHaveBeenCalled();

  await h.setReady(true);
  expect(h.setup.hidden).toBe(true);
  expect(h.panel.hidden).toBe(false);
  expect(h.connections.hidden).toBe(false);
  expect(h.client.getManagedLlamaServer).toHaveBeenCalledExactlyOnceWith("dev");
  await h.open();
  expect(h.llamaDialog()?.open).toBe(true);
  const calls = h.client.getManagedLlamaServer.mock.calls.length;

  await h.setReady(false);
  expect(h.setup.hidden).toBe(false);
  expect(h.panel.hidden).toBe(true);
  expect(h.connections.hidden).toBe(true);
  expect(h.llamaDialog()?.open).toBe(false);
  await h.open();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.llamaDialog()?.open).toBe(false);
  expect(h.client.getManagedLlamaServer).toHaveBeenCalledTimes(calls);
  expect(h.client.managedLlamaServerAction).not.toHaveBeenCalled();

  await h.setReady(true);
  expect(h.panel.hidden).toBe(false);
  expect(h.connections.hidden).toBe(false);
  expect(h.client.getManagedLlamaServer).toHaveBeenCalledTimes(calls + 1);
});

test.each([1600, 1440, 390])("account cards stay gated through late module and status responses at %ipx", async width => {
  let finishImport!: () => void;
  const pendingImport = new Promise<void>(resolve => { finishImport = resolve; });
  let finishStatus!: () => void;
  const pendingStatus = new Promise<void>(resolve => { finishStatus = resolve; });
  const status = vi.fn(async () => {
    await pendingStatus;
    return { available: true, connected: false };
  });
  const mounted = vi.fn();
  const load = vi.fn(async (isGmail: boolean) => {
    await pendingImport;
    return {
      mountHome(options: { overview: HomeWidgetElement }) {
        mounted();
        return (isGmail ? mountGmail : mountCalendar)({ ...options, api: { status } });
      },
    };
  });
  const mountBundled = pluginHome.mountBundledPluginHome;
  // Use local versions of the two browser modules normally imported via HTTP.
  const spy = vi.spyOn(pluginHome, "mountBundledPluginHome").mockImplementation(
    (options: { overview: HomeWidgetElement }) => mountBundled({
      ...options, load: () => load(options.overview.hasAttribute("data-home-gmail")),
    }),
  );
  try {
    const h = fixture(false, width);
    const accounts = h.root.querySelector(".home-account-cards")!;
    expect(accounts.hidden).toBe(true);
    await h.start();
    expect(load).not.toHaveBeenCalled();
    await h.setReady(true);
    expect(load).toHaveBeenCalledTimes(2);
    await h.setReady(false);
    finishImport();
    await settle();
    expect(mounted).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    await h.setReady(true);
    expect(mounted).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenCalledTimes(2);
    await h.setReady(false);
    finishStatus();
    await settle();
    expect(accounts.hidden).toBe(true);
    expect(accounts.querySelectorAll("button")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(status).toHaveBeenCalledTimes(2);
    await h.setReady(true);
    expect(accounts.hidden).toBe(false);
    expect(accounts.querySelector(".gmail-home-tile")?.hidden).toBe(false);
    expect(accounts.querySelector(".google-calendar-home-tile")?.hidden).toBe(false);
    expect(h.root.querySelector('[data-home-widget="gmail"]')).toBeNull();
    expect(h.root.querySelector('[data-home-widget="google-calendar"]')).toBeNull();
    await h.setReady(false);
    expect(accounts.hidden).toBe(true);
    expect(accounts.querySelectorAll("button")).toHaveLength(0);
  } finally {
    spy.mockRestore();
  }
});

test("a delayed llama status cannot update or restart Home polling after onboarding returns", async () => {
  const h = fixture(true);
  await h.start();
  expect(h.status()).toBe("Running");
  let resolve!: (value: { server: ReturnType<typeof server> }) => void;
  const pending = new Promise<{ server: ReturnType<typeof server> }>(done => { resolve = done; });
  h.client.getManagedLlamaServer.mockImplementationOnce(() => pending);
  await vi.advanceTimersByTimeAsync(10_000);
  const calls = h.client.getManagedLlamaServer.mock.calls.length;
  await h.setReady(false);
  resolve({ server: server("stopped") });
  await settle();
  expect(h.panel.hidden).toBe(true);
  expect(h.connections.hidden).toBe(true);
  expect(h.status()).toBe("Running");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.client.getManagedLlamaServer).toHaveBeenCalledTimes(calls);
  await h.setReady(true);
  expect(h.panel.hidden).toBe(false);
  expect(h.status()).toBe("Running");
  expect(h.client.getManagedLlamaServer).toHaveBeenCalledTimes(calls + 1);
});

test.each([720, 1280, 1600])("Home Connections stay hidden during onboarding at width %s even if a child unhides", async width => {
  const h = fixture(false, width);
  expect(h.connections.hidden).toBe(true);
  await h.start();
  h.panel.hidden = false;
  h.sandbox.hidden = false;
  expect(h.connections.hidden).toBe(true);
  expect(h.setup.hidden).toBe(false);
  await h.setReady(true);
  expect(h.connections.hidden).toBe(false);
  await h.setReady(false);
  h.panel.hidden = false;
  h.sandbox.hidden = false;
  expect(h.connections.hidden).toBe(true);
  expect(h.setup.hidden).toBe(false);
});

test("Home reads sandbox status only after onboarding, including when the user re-enters setup", async () => {
  const h = fixture();
  const read = h.client.getToolSandboxHome;
  expect(h.sandbox.hidden).toBe(true);
  await h.start();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(h.sandbox.hidden).toBe(true);
  expect(read).not.toHaveBeenCalled();

  await h.setReady(true);
  expect(h.sandbox.hidden).toBe(false);
  expect(read).toHaveBeenCalledExactlyOnceWith("dev");
  expect(h.sandboxStatus().textContent).toBe("Ready at last check");
  const card = h.connections.querySelector('[data-home-connection="sandbox"]')!;
  expect(card).toBe(h.sandbox.querySelector('[data-home-connection="sandbox"]'));
  expect(h.sandbox.querySelector("button")).toBe(card);
  expect(card.type).toBe("button");
  expect(card.hasAttribute("aria-haspopup")).toBe(false);

  const stale = deferredSandboxSnapshot();
  read.mockReturnValueOnce(stale.promise);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(read).toHaveBeenCalledTimes(2);
  await h.setReady(false);
  expect(h.sandbox.hidden).toBe(true);
  stale.resolve(sandboxSnapshot(true, { state: "preparing", message: "Delayed preparation status" }));
  await settle();
  expect(h.sandboxStatus().textContent).not.toBe("Preparing…");
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(2);

  read.mockResolvedValue(sandboxSnapshot(false, observed("ready")));
  await h.setReady(true);
  expect(read).toHaveBeenCalledTimes(3);
  expect(h.sandbox.hidden).toBe(false);
  expect(h.sandboxStatus().textContent).toBe("Off");
  expect(h.client.getToolSandboxHost).not.toHaveBeenCalled();
  expect(h.client.prepareToolSandboxHost).not.toHaveBeenCalled();
});

test("Home ignores pending sandbox reads from a previous environment and refreshes when reopened", async () => {
  const h = fixture(true);
  const read = h.client.getToolSandboxHome;
  const stale = deferredSandboxSnapshot();
  read.mockReturnValueOnce(stale.promise);
  await h.start();
  expect(read).toHaveBeenCalledExactlyOnceWith("dev");
  read.mockResolvedValue(sandboxSnapshot(false, observed("ready")));
  await h.setEnvironment("travel");
  expect(read).toHaveBeenLastCalledWith("travel");
  expect(h.sandboxStatus().textContent).toBe("Off");
  stale.resolve(sandboxSnapshot(true, observed("ready")));
  await settle();
  expect(h.sandboxStatus().textContent).toBe("Off");

  h.feature.setActive(false);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(read).toHaveBeenCalledTimes(2);
  h.feature.setActive(true);
  await settle();
  expect(read).toHaveBeenCalledTimes(3);
  expect(read).toHaveBeenLastCalledWith("travel");
});

test.each([
  ["On", sandboxSnapshot(true, { state: "idle" })],
  ["Preparing…", sandboxSnapshot(true, { state: "preparing", message: "Preparing tools" })],
  ["Updating…", sandboxSnapshot(true, { state: "preparing", operation: "update", message: "Updating tools" })],
  ["Ready at last check", sandboxSnapshot(true, observed("ready"))],
  ["Setup needed", sandboxSnapshot(true, observed("setup_required"))],
  ["Update available", sandboxSnapshot(true, observed("setup_required", "checked", true))],
  ["Setup incomplete", sandboxSnapshot(true, observed("setup_required", "finished"))],
  ["Unavailable", sandboxSnapshot(true, observed("unavailable"))],
  ["Unknown", sandboxSnapshot(null, observed("ready"))],
  ["Off", sandboxSnapshot(false, observed("ready"))],
] as const)("Home displays %s without probing or preparing the sandbox", async (status, snapshot) => {
  const h = fixture(true);
  h.client.getToolSandboxHome.mockResolvedValue(snapshot);
  await h.start();
  expect(h.sandboxStatus().textContent).toBe(status);
  if (status === "On") {
    expect(h.sandboxStatus().dataset.tone).toBe("neutral");
    expect(h.sandbox.querySelector("button")?.getAttribute("aria-label")).toContain("Not checked");
    expect(h.sandbox.textContent).toContain("hasn’t been checked");
    expect(h.sandbox.querySelector("[data-connection-hint]")?.textContent).toBe("Not checked");
  } else {
    expect(h.sandbox.querySelector("[data-connection-hint]")?.hidden).toBe(true);
  }
  expect(h.client.getToolSandboxHost).not.toHaveBeenCalled();
  expect(h.client.prepareToolSandboxHost).not.toHaveBeenCalled();
});

test("the sandbox Settings button opens Plugins and invalidates late focus after navigation", async () => {
  const h = fixture();
  const button = h.sandbox.querySelector("button")!;
  await h.start();
  button.dispatch("click");
  expect(h.prepare).not.toHaveBeenCalled();
  await h.setReady(true);
  expect(button.type).toBe("button");
  expect(button.getAttribute("aria-label")).toContain("Settings");
  expect(button.hasAttribute("aria-haspopup")).toBe(false);
  button.focus();
  expect(h.documentRoot.activeElement).toBe(button);
  button.dispatch("click");
  await settle();
  expect(h.prepare).toHaveBeenCalledExactlyOnceWith("plugins", { focus: false });
  expect(h.activate).toHaveBeenCalledTimes(1);
  const isCurrent = h.focusSandboxSettings.mock.calls[0]![0];
  expect(isCurrent()).toBe(true);
  h.navigate("home");
  h.navigate("plugins");
  expect(isCurrent()).toBe(false);
  expect(h.client.getToolSandboxHost).not.toHaveBeenCalled();
  expect(h.client.prepareToolSandboxHost).not.toHaveBeenCalled();
});

test("the sandbox Settings button drops an activation prepared for a former environment", async () => {
  const h = fixture(true);
  await h.start();
  let finish!: () => void;
  h.prepare.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(h.activate); }));
  h.sandbox.querySelector("button")!.dispatch("click");
  await h.setEnvironment("travel");
  await h.setEnvironment("dev");
  finish();
  await settle();
  expect(h.activate).not.toHaveBeenCalled();
  expect(h.focusSandboxSettings).not.toHaveBeenCalled();
});

test("a failed Home snapshot clears the last healthy sandbox status and can recover", async () => {
  const h = fixture(true);
  await h.start();
  h.client.getToolSandboxHome.mockRejectedValueOnce(new Error("Offline"));
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.sandboxStatus().textContent).toBe("Unavailable");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.sandboxStatus().textContent).toBe("Ready at last check");
});
