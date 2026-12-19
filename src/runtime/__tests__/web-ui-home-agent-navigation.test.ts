import { expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { createWorkspaceRouteController } from "../../web-ui/app/controllers/workspace-route-controller.js";
// @ts-expect-error Browser-only module has no declaration surface.
import { createWorkspaceShell } from "../../web-ui/app/components/workspace-shell.js";
import { readWorkspaceRoute } from "../../web-ui/app/lib/workspace-route.js";
import { createWorkspaceShellHarness } from "./support/workspace-shell-harness.js";

function fixture(initial: string, supported = true) {
  const harness = createWorkspaceShellHarness();
  const address = new URL(initial, "http://localhost");
  const writeAddress = (_state: object, _title: string, url: string) => {
    address.href = new URL(url, address).href;
  };
  const events = new EventTarget();
  const history = { state: {}, replaceState: vi.fn(writeAddress), pushState: vi.fn(writeAddress) };
  let environment = "dev";
  let selected = "";
  const shell = createWorkspaceShell(harness);
  shell.load();
  const agents = {
    supportsAgents: () => supported,
    selectedId: () => selected,
    openRoute: vi.fn(async (id: string) => {
      expect(shell.activeWorkspace()).toBe("home");
      selected = id;
      return true;
    }),
  };
  const changeEnvironment = vi.fn(async (value: string, options: { commitEnvironmentOptions(): boolean }) => {
    if (!options.commitEnvironmentOptions()) return false;
    environment = value;
    selected = "";
    return true;
  });
  const openSession = vi.fn();
  const options = [{ value: "dev" }, { value: "prod" }];
  const controller = createWorkspaceRouteController({
    viewport: { location: address, history, addEventListener: events.addEventListener.bind(events) },
    shell,
    agents,
    configuration: { navigationRevision: () => 0 },
    schedules: { navigationRevision: () => 0, selectedJobId: () => "" },
    selection: { environmentOptions: () => options },
    getEnvironmentId: () => environment,
    getSessionId: () => "ordinary-chat",
    restoreLastSession: vi.fn(),
    changeEnvironment,
    openSession,
  });
  controller.bind();
  return {
    ...harness, agents, shell, changeEnvironment, openSession, history,
    url: () => address.pathname + address.search,
    async start() {
      environment = controller.bootstrapEnvironment(options, "dev", "dev");
      await controller.restoreInitial();
    },
    focusAgent(id: string) {
      selected = id;
      controller.sync();
    },
    async visit(url: string) {
      const prior = history.replaceState.mock.calls.length;
      address.href = new URL(url, address).href;
      events.dispatchEvent(new Event("popstate"));
      await vi.waitFor(() => expect(history.replaceState.mock.calls.length).toBeGreaterThan(prior));
    },
  };
}

test.each(["agents", "home"])("%s agent links open on Home without taking over ordinary chat", async path => {
  const f = fixture(`/${path}?environment=prod&agent=agent%2Fa&session=forged`);
  await f.start();
  expect(f.agents.openRoute).toHaveBeenCalledExactlyOnceWith("agent/a");
  expect(f.dom.homeWorkspaceButton.getAttribute("aria-current")).toBe("page");
  expect(f.dom.homeWorkspacePanel.hidden).toBe(false);
  expect(f.openSession).not.toHaveBeenCalled();
  expect(f.url()).toBe("/home?environment=prod&agent=agent%2Fa");
  expect(f.history.pushState).not.toHaveBeenCalled();
});

test("a plain Home entry does not open any agent and history restores individual selections", async () => {
  const f = fixture("/home");
  await f.start();
  expect(f.agents.openRoute).not.toHaveBeenCalled();
  f.focusAgent("a");
  await Promise.resolve();
  expect(f.url()).toBe("/home?environment=dev&agent=a");
  await f.visit("/home?environment=dev");
  expect(f.agents.openRoute).toHaveBeenLastCalledWith("");
  await f.visit("/spaces");
  expect(f.shell.activeWorkspace()).toBe("spaces");
  expect(f.url()).toBe("/spaces");
  await f.visit("/agents?environment=prod&agent=b");
  expect(f.changeEnvironment).toHaveBeenCalledExactlyOnceWith("prod", expect.any(Object));
  expect(f.agents.openRoute).toHaveBeenLastCalledWith("b");
  expect(f.url()).toBe("/home?environment=prod&agent=b");
  await f.visit("/chat?environment=prod");
  expect(f.url()).toBe("/chat?environment=prod&session=ordinary-chat");
  expect(await f.shell.activateWorkspace("agents")).toBe(true);
  expect(f.shell.activeWorkspace()).toBe("home");
});

test.each([
  "/agents?environment=missing&agent=a",
  "/home?environment=&agent=a",
  "/home?environment=" + "x".repeat(513) + "&agent=a",
  "/home?environment=prod&environment=dev&agent=a",
  "/home?environment=dev&agent=a&agent=b",
  "/home?environment=dev&spark=1&agent=a",
  "/unknown?environment=dev&agent=a",
])("a foreign or ambiguous target cannot select an agent through %s", async path => {
  const f = fixture(path);
  await f.start();
  expect(f.agents.openRoute).not.toHaveBeenCalled();
  expect(f.url()).toBe("/home?environment=dev");
});

test("agent history respects setup and backend guards", async () => {
  const setup = fixture("/agents?environment=dev&agent=a");
  setup.shell.runtimeAvailabilityChanged({ status: "setup_required" });
  await setup.start();
  expect(setup.agents.openRoute).not.toHaveBeenCalled();
  expect(setup.url()).toBe("/home?environment=dev");
  setup.shell.runtimeAvailabilityChanged({ status: "ready" });
  await setup.visit("/home?environment=dev&agent=a");
  expect(setup.agents.openRoute).toHaveBeenCalledExactlyOnceWith("a");
  const bridge = fixture("/home?environment=prod&agent=a", false);
  await bridge.start();
  expect(bridge.url()).toBe("/home?environment=dev");
  await bridge.visit("/agents?environment=prod&agent=a");
  expect(bridge.changeEnvironment).not.toHaveBeenCalled();
  expect(bridge.agents.openRoute).not.toHaveBeenCalled();
  expect(bridge.url()).toBe("/home?environment=dev");
});

test("other workspaces do not carry an agent window", () => {
  expect(readWorkspaceRoute({ pathname: "/chat", search: "?agent=agent-a" }).agent).toBeUndefined();
});
