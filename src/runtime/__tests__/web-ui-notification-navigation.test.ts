import { afterEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { createNotificationsFeature } from "../../web-ui/app/notifications-feature.js";
// @ts-expect-error Browser-only module has no declaration surface.
import { createWorkspaceShell } from "../../web-ui/app/components/workspace-shell.js";
// @ts-expect-error Browser-only module has no declaration surface.
import { createWorkspaceRouteController } from "../../web-ui/app/controllers/workspace-route-controller.js";
import { createWorkspaceShellHarness } from "./support/workspace-shell-harness.js";

const workspace = vi.hoisted(() => ({ create: vi.fn(), render: vi.fn() }));
vi.mock("../../web-ui/app/components/notifications/dom.js", () => ({
  mountNotificationsDom: vi.fn(),
}));
vi.mock("../../web-ui/app/components/notifications/workspace.js", () => ({
  createNotificationsWorkspace: workspace.create,
}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const notice = {
  id: "notice", kind: "reply", environmentId: "dev", sessionId: "chat-a",
  sourceUrl: "/chat?environment=dev&session=chat-a", readAt: null,
};

function createFixture(backend: string | undefined = "runtime") {
  const harness = createWorkspaceShellHarness();
  let environment = "dev";
  let available = backend === "runtime";
  const assign = vi.fn();
  const send = vi.fn();
  const state = { connected: false };
  vi.stubGlobal("window", { location: { assign } });
  vi.stubGlobal("document", { visibilityState: "visible", hasFocus: () => true });
  workspace.create.mockReturnValue({ render: workspace.render });
  const client = {
    supportsNotifications: () => available,
    listNotifications: vi.fn(async () => ({
      items: [{ ...notice, environmentId: environment }], unreadCount: 1,
    })),
    markNotificationsRead: vi.fn(async () => {}),
  };
  let feature: ReturnType<typeof createNotificationsFeature>;
  const shell = createWorkspaceShell({
    ...harness,
    isWorkspaceAvailable: (destination: string) => feature.isWorkspaceAvailable(destination),
    onWorkspaceChange: (destination: string) => feature.workspaceChanged(destination),
  });
  feature = createNotificationsFeature({
    dom: harness.dom, state, client, shell,
    getEnvironmentId: () => environment, send,
  });
  shell.load();
  shell.bind();
  return {
    ...harness, client, shell, feature, assign, send, state,
    open: (item = notice) => workspace.create.mock.calls.at(-1)![0].actions.openSource(item),
    environment: () => environment,
    setBackend(value: string) {
      available = value === "runtime";
      feature.refreshAvailability();
    },
    setEnvironment(value: string) {
      environment = value;
      feature.environmentChanged();
    },
  };
}

test("only an attended Home window suppresses its agent's notifications", () => {
  const f = createFixture();
  f.state.connected = true;
  let attended = "";
  f.feature.setAgents({ selectedId: () => "selected", attendedId: () => attended });
  f.feature.presenceChanged();
  attended = "selected";
  f.feature.presenceChanged();
  attended = "";
  f.feature.presenceChanged();
  attended = "selected";
  f.feature.presenceChanged();
  const scope = { type: "notification_presence", environment: "dev" };
  expect(f.send.mock.calls).toEqual([
    [{ ...scope, active: false, sessionId: "" }],
    [{ ...scope, active: true, agentId: "selected" }],
    [{ ...scope, active: false, sessionId: "" }],
    [{ ...scope, active: true, agentId: "selected" }],
  ]);
});

test("an expanded agent keeps Chat notifications enabled while the agent menu is open", async () => {
  const f = createFixture();
  await f.shell.activateWorkspace("chat");
  Object.assign(f.state, { connected: true, currentSessionId: "chat-1" });
  let covered = true, attended = "abot";
  f.feature.setAgents({ attendedId: () => attended, coversChat: () => covered });
  f.feature.presenceChanged();
  expect(f.send.mock.lastCall?.[0]).toMatchObject({ active: true, agentId: "abot" });
  attended = "";
  f.feature.presenceChanged();
  expect(f.send.mock.lastCall?.[0]).toMatchObject({ active: false, sessionId: "chat-1" });
  covered = false;
  f.feature.presenceChanged();
  expect(f.send.mock.lastCall?.[0]).toMatchObject({ active: true, sessionId: "chat-1" });
  f.state.connected = false;
  f.feature.presenceChanged();
});

describe("notification backend navigation", () => {
  test.each(["bridge", "unconfigured"])("%s hides and rejects the notification workspace", async (backend) => {
    const f = createFixture(backend);
    await f.feature.setReady();
    expect(f.dom.notificationsWorkspaceButton.hidden).toBe(true);
    expect(f.dom.notificationsWorkspaceButton.disabled).toBe(true);
    expect(await f.shell.activateWorkspace("notifications")).toBe(false);
    expect(await f.shell.prepareWorkspaceActivation("notifications")).toBeNull();
    await f.dom.notificationsWorkspaceButton.dispatch("click");
    expect(f.dom.notificationsWorkspacePanel.hidden).toBe(true);
    expect(f.client.listNotifications).not.toHaveBeenCalled();
    expect(await f.shell.activateWorkspace("config")).toBe(true);
  });

  test("bootstrap enables native navigation and a backend change invalidates prepared and active views", async () => {
    const f = createFixture("unconfigured");
    f.setBackend("runtime");
    await f.feature.setReady();
    expect(f.dom.notificationsWorkspaceButton.hidden).toBe(false);
    expect(f.dom.notificationsWorkspaceButton.disabled).toBe(false);
    const commit = await f.shell.prepareWorkspaceActivation("notifications");
    f.setBackend("bridge");
    expect(commit()).toBe(false);
    f.setBackend("runtime");
    expect(await f.shell.activateWorkspace("notifications")).toBe(true);
    f.setBackend("bridge");
    await vi.waitFor(() => expect(f.shell.activeWorkspace()).toBe("chat"));
    expect(f.dom.notificationsWorkspacePanel.hidden).toBe(true);
    expect(f.dom.notificationsWorkspaceButton.hidden).toBe(true);
  });

  test.each([undefined, "setup_required"])("a Bridge startup deep link is rejected before environment or conversation changes during %s", async (status) => {
    const f = createFixture("bridge");
    if (status) f.shell.runtimeAvailabilityChanged({ status });
    const replaceState = vi.fn();
    const changeEnvironment = vi.fn();
    const restoreLastSession = vi.fn();
    const routes = createWorkspaceRouteController({
      viewport: {
        location: new URL("http://localhost/notifications?environment=prod"),
        history: { state: {}, replaceState },
      },
      shell: f.shell,
      configuration: { activeCategory: () => "models", navigationRevision: () => 0 },
      selection: { environmentOptions: () => [{ value: "dev" }, { value: "prod" }] },
      schedules: { selectedJobId: () => "", navigationRevision: () => 0 },
      getEnvironmentId: f.environment, getSessionId: () => "",
      changeEnvironment, restoreLastSession, loadSessions: vi.fn(), openSession: vi.fn(),
    });
    await routes.restoreInitial();
    expect(f.shell.activeWorkspace()).toBe("home");
    expect(changeEnvironment).not.toHaveBeenCalled();
    expect(restoreLastSession).not.toHaveBeenCalled();
    expect(replaceState).toHaveBeenCalledWith(expect.anything(), "", "/home?environment=dev");
    expect(f.client.listNotifications).not.toHaveBeenCalled();
  });
});

describe("notification source opening", () => {
  test("opens a committed SPARK initiative at its exact message reference", async () => {
    const f = createFixture();
    (window.location as unknown as { href: string }).href = "http://localhost/home";
    await f.feature.setReady();
    await f.shell.activateWorkspace("notifications");
    const openSession = vi.fn(async () => true);
    f.feature.setCompanionChat({ openSession });
    await f.open({ ...notice, kind: "proposal", sessionId: "spark-companion",
      sourceUrl: "/home?environment=dev&spark=1&message=initiative%3Aproposal-1&messageCreatedAt=1000" });
    expect(openSession).toHaveBeenCalledWith("spark-companion", "initiative:proposal-1", { createdAt: 1000, requestId: null });
    expect(f.assign).not.toHaveBeenCalled();
  });

  test.each(["environment", "navigation"])("does not follow a stale ordinary fallback after %s changes during companion lookup", async (change) => {
    const f = createFixture();
    (window.location as unknown as { href: string }).href = "http://localhost/home";
    await f.feature.setReady();
    await f.shell.activateWorkspace("notifications");
    let resolveOpen!: (opened: boolean) => void;
    const openSession = vi.fn(() => new Promise<boolean>((resolve) => { resolveOpen = resolve; }));
    f.feature.setCompanionChat({ openSession });
    const pending = f.open({ ...notice, sourceUrl: "/home?environment=dev&spark=1&message=2&messageCreatedAt=100&request=r" });
    await vi.waitFor(() => expect(openSession).toHaveBeenCalled());
    expect(openSession).toHaveBeenCalledWith(notice.sessionId, "2", { createdAt: 100, requestId: "r" });
    if (change === "environment") f.setEnvironment("prod");
    else await f.shell.activateWorkspace("home");
    resolveOpen(false);
    await pending;
    expect(f.assign).not.toHaveBeenCalled();
  });

  test("opens its source even when marking the notification read rejects", async () => {
    const f = createFixture();
    await f.feature.setReady();
    await f.shell.activateWorkspace("notifications");
    f.client.markNotificationsRead.mockRejectedValueOnce(new Error("Read update failed"));
    await f.open();
    expect(f.client.markNotificationsRead).toHaveBeenCalledWith({ ids: ["notice"], read: true }, "dev");
    expect(f.assign).toHaveBeenCalledWith(notice.sourceUrl);
    expect(f.feature.snapshot().error).toBe("Read update failed");
  });

  test.each(["environment", "navigation", "backend"])("does not reopen an old source after %s changes during the read", async (change) => {
    const f = createFixture();
    await f.feature.setReady();
    await f.shell.activateWorkspace("notifications");
    let rejectRead!: (error: Error) => void;
    f.client.markNotificationsRead.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectRead = reject; }));
    const pending = f.open();
    if (change === "environment") {
      f.setEnvironment("prod");
      f.setEnvironment("dev");
    }
    if (change === "navigation") {
      await f.shell.activateWorkspace("home");
      await f.shell.activateWorkspace("notifications");
    }
    if (change === "backend") f.setBackend("bridge");
    rejectRead(new Error("Late read failure"));
    await pending;
    expect(f.assign).not.toHaveBeenCalled();
  });
});


test("a pending workspace request prevents an older notification read from opening its source", async () => {
  const f = createFixture();
  await f.feature.setReady();
  await f.shell.activateWorkspace("notifications");
  let finishRead!: () => void, finishNavigation!: (accepted: boolean) => void;
  f.client.markNotificationsRead.mockReturnValueOnce(new Promise<void>((resolve) => { finishRead = resolve; }));
  const opening = f.open();
  f.shell.addWorkspaceGuard(() => new Promise<boolean>((resolve) => { finishNavigation = resolve; }));
  const navigating = f.shell.activateWorkspace("home");
  await vi.waitFor(() => expect(finishNavigation).toBeTypeOf("function"));
  finishRead(); await opening;
  expect(f.assign).not.toHaveBeenCalled();
  finishNavigation(false);
  expect(await navigating).toBe(false);
  expect(f.shell.activeWorkspace()).toBe("notifications");
});
