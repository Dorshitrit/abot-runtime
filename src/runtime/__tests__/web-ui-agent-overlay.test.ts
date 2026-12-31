import { expect, test, vi } from "vitest";
import { createConversationReadStateController } from "../../web-ui/app/controllers/conversation-read-state-controller.js";
// @ts-expect-error Browser-only module.
import { createAgentsFeature } from "../../web-ui/app/agents-feature.js";

const createView = vi.hoisted(() => vi.fn());
const createController = vi.hoisted(() => vi.fn());
const createPlacement = vi.hoisted(() => vi.fn());
vi.mock("../../web-ui/app/components/agents/workspace-view.js", () => ({ createAgentsWorkspaceView: createView }));
vi.mock("../../web-ui/app/components/agents/workspace-controller.js", () => ({ createAgentsWorkspaceController: createController }));
vi.mock("../../web-ui/app/components/agents/rail-placement.js", () => ({ createAgentRailPlacement: createPlacement }));
vi.mock("../../web-ui/app/services/workspace-state.js", () => ({ workspaceStorage: () => ({}) }));

function fixture(workspace = "spaces") {
  let environment = "dev", docked = true;
  const onChatRevealed = vi.fn(), hasExpandedWindow = vi.fn(() => false);
  let host: object | null = null;
  const app = { querySelector: vi.fn() };
  const environmentSelect = new EventTarget();
  const shell = {
    activeWorkspace: () => workspace, isInitialSetup: () => false,
    subscribeWorkspaceChange: vi.fn(), subscribeRuntimeAvailabilityChange: vi.fn(),
  };
  const setActive = vi.fn(), onAttendanceChange = vi.fn(), onNavigationChange = vi.fn();
  createView.mockReturnValue({
    setOverlayHost(next: object | null) { const moved = host !== next; host = next; return moved; },
    focusDialog: vi.fn(), isAttended: () => true, hasExpandedWindow,
  });
  createPlacement.mockReturnValue({ sync: () => docked });
  createController.mockReturnValue({ bind: vi.fn(), selectedId: () => "abot", setActive });
  const agents = createAgentsFeature({
    dom: { app, environmentSelect, homeDashboardRoot: { querySelector: () => ({}) } },
    client: { supportsAgents: () => true }, shell, getEnvironmentId: () => environment,
    onAttendanceChange, onNavigationChange, onChatRevealed,
  });
  agents.refreshAvailability();
  return {
    agents, setActive, onAttendanceChange, onNavigationChange, app, host: () => host,
    onChatRevealed,
    expand(value: boolean) {
      hasExpandedWindow.mockReturnValue(value);
      createView.mock.lastCall![0].onAttendanceChange();
    },
    rail: createPlacement.mock.lastCall![0], controller: createController.mock.lastCall![0],
    changePage() { workspace = "schedules"; shell.subscribeWorkspaceChange.mock.lastCall![0](); },
    changeEnvironment() { environment = "prod"; environmentSelect.dispatchEvent(new Event("change")); },
    collapse() { docked = false; createPlacement.mock.lastCall![0].onLayoutChange(); },
  };
}

test("only an explicit sidebar chat activates agent windows outside Home without writing a route", () => {
  const f = fixture();
  expect(f.setActive).toHaveBeenLastCalledWith(false, true);
  expect(f.agents.attendedId()).toBe("");
  expect(f.rail.showConversations()).toBe(true);
  expect(f.host()).toBe(f.app);
  expect(f.setActive).toHaveBeenLastCalledWith(true, true);
  f.controller.onNavigationChange();
  expect(f.onNavigationChange).not.toHaveBeenCalled();
  expect(f.agents.attendedId()).toBe("abot");
});

test.each(["restore", "close"])("a covered chat defers pending and new read receipts until %s", action => {
  const f = fixture("chat");
  f.rail.showConversations();
  const tasks: Array<() => void> = [];
  const markSessionRead = vi.fn(async () => ({ readState: { unreadCount: 0 } }));
  const read = createConversationReadStateController({
    state: {
      currentSessionId: "chat-1", sessionViewVersion: 1,
      messages: [{ id: "msg-4", role: "assistant", text: "Reply", requestId: "req-4" }],
    },
    client: { markSessionRead }, selectedEnvironmentId: () => "dev",
    applyReadState: vi.fn(), recordControlEvent: vi.fn(), scheduleTask: task => tasks.push(task),
    isConversationVisible: () => !f.agents.coversChat(),
  });
  f.onChatRevealed.mockImplementation(read.markCurrentSessionReadSoon);
  read.markCurrentSessionReadSoon();
  f.expand(true);
  tasks.shift()!();
  read.markCurrentSessionReadSoon();
  expect(tasks).toHaveLength(0);
  expect(markSessionRead).not.toHaveBeenCalled();
  if (action === "close") f.controller.onLastWindowClosed();
  else f.expand(false);
  expect(tasks).toHaveLength(1);
  tasks.shift()!();
  expect(markSessionRead).toHaveBeenCalledWith({ environmentId: "dev", sessionId: "chat-1", readThroughMessageId: 4 });
});

test.each(["changePage", "changeEnvironment"] as const)("leaving a covered chat via %s never replays the previous read", action => {
  const f = fixture("chat");
  f.rail.showConversations();
  f.expand(true);
  f[action]();
  expect(f.onChatRevealed).not.toHaveBeenCalled();
});

test.each(["changePage", "changeEnvironment", "collapse", "close"] as const)("overlay releases agent presence on %s", action => {
  const f = fixture();
  f.rail.showConversations();
  f.onAttendanceChange.mockClear();
  if (action === "close") f.controller.onLastWindowClosed();
  else f[action]();
  expect(f.host()).toBeNull();
  expect(f.setActive).toHaveBeenLastCalledWith(false, action !== "collapse");
  expect(f.agents.attendedId()).toBe("");
  expect(f.onAttendanceChange).toHaveBeenCalledOnce();
});
