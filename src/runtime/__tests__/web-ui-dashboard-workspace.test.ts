import { describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { createDashboardWorkspace } from "../../web-ui/app/components/dashboard/workspace.js";
// @ts-expect-error Browser-only module has no declaration surface.
import { renderDashboardAutomations } from "../../web-ui/app/components/dashboard/automations.js";
// @ts-expect-error Browser-only module has no declaration surface.
import { createHomeGuidance } from "../../web-ui/app/components/home-guidance/home-guidance.js";
import { createHomeWidgetsHarness, type HomeWidgetElement } from "./support/home-widgets-harness.js";

function dashboardHarness(passiveLearning?: { mountHome: ReturnType<typeof vi.fn> }) {
  const harness = createHomeWidgetsHarness(1600, false);
  const root = harness.root;
  const actions = {
    createJob: vi.fn(), continueConversation: vi.fn(), openJobs: vi.fn(),
    openConversation: vi.fn(), refresh: vi.fn(),
  };
  const workspace = createDashboardWorkspace({ root, actions, passiveLearning });
  const node = (selector: string) => root.querySelector(selector) as HomeWidgetElement;
  const refs = {
    learning: node("[data-dashboard-learning]"),
    learningContent: node("[data-dashboard-learning-content]"),
    automations: node("[data-dashboard-automations]"),
    resources: node("[data-dashboard-resources]"),
    overview: node(".home-overview"),
    accounts: node(".home-account-cards"),
    activity: node("[data-dashboard-activity]"),
    conversations: node("[data-dashboard-conversations]"),
    composer: node("[data-dashboard-composer]"),
    setup: node("[data-dashboard-setup]"),
    approvals: node("[data-dashboard-approvals]"),
    content: node(".home-workspace-content"),
    dock: node("[data-dashboard-approval-dock]"),
  };
  return {
    workspace, root, refs, actions,
    click(dataset: Record<string, string>, disabled = false) {
      const button = harness.createElement("button");
      Object.assign(button.dataset, dataset);
      button.disabled = disabled;
      const panel = refs.conversations;
      panel.append(button);
      button.dispatch("click");
      button.remove();
    },
  };
}

const loaded = {
  sessions: [{ id: "session-one", title: "Conversation", unreadCount: 2 }],
  runs: [],
  loadingSessions: false,
  loadingActivity: false,
  sessionsError: "",
  activityError: "",
  supportsSchedules: true,
  composerAvailable: true,
};

describe("dashboard presentation interactions", () => {
  test("keeps greeting, Spark, attention and recent work in the scroller above a stable composer and connections", () => {
    const { workspace, refs } = dashboardHarness({ mountHome: vi.fn() });
    workspace.render(loaded);
    const content = refs.content.children.filter((child) => typeof child !== "string");
    expect(content[0]).toBe(refs.learning.closest(".home-hero"));
    expect(refs.learning.parentElement).toBe(content[0].querySelector(".home-hero-actions"));
    expect(content[0].querySelector("[data-home-greeting]")).toBeTruthy();
    expect(content[1]).toBe(refs.content.querySelector("[data-home-agents]"));
    expect(content[0].querySelector("[data-dashboard-tables]")).toBeTruthy();
    const body = refs.content.parentElement!;
    const connections = body.querySelector(".home-connections")!;
    const regions = body.children.filter(child => typeof child !== "string");
    expect(regions).toEqual([refs.content, refs.accounts, refs.dock, refs.composer.parentElement, connections]);
    expect(connections.querySelector("[data-home-sandbox]")).toBe(workspace.sandboxHost);
    expect(connections.querySelector("[data-home-socket]")).toBe(workspace.socketHost);
    expect(connections.querySelector("[data-home-llama]")).toBe(workspace.llamaHost);
    expect(connections.querySelector("[data-home-computer]")).toBeTruthy();
    expect(content.indexOf(refs.resources)).toBeLessThan(content.indexOf(refs.overview));
    expect(content).toContain(refs.overview);
    expect(content).not.toContain(refs.accounts);
    const panels = refs.overview.children.filter((child) => typeof child !== "string");
    expect(panels[0]).toBe(refs.conversations);
    expect(panels[1]).toBe(refs.activity);
  });

  test("mounts passive memory beside Tables and Spark without a guidance banner in the timeline", async () => {
    const { refs, root, workspace } = dashboardHarness();
    workspace.render(loaded);
    const guidance = createHomeGuidance({
      container: refs.content, homeRegion: root.parentElement,
      client: { loadLongTermMemoryStatus: async () => ({ status: { enabled: false } }), getRuntimePlugins: async () => ({ plugins: [] }) },
      getEnvironmentId: () => "dev", getLearningSnapshot: () => null,
      isRuntimeReady: () => true, supportsConnection: () => false,
      getConnectionState: () => null, storage: { getItem: () => null },
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    const suggestion = refs.content.querySelector('[aria-label="Setup suggestion"]')!;
    const memory = refs.content.querySelector("[data-dashboard-memory]")!;
    expect(memory.hidden).toBe(false);
    expect(memory.parentElement).toBe(refs.learning.parentElement);
    expect(memory.closest(".home-hero")).toBe(refs.content.querySelector(".home-hero"));
    expect(refs.content.querySelector("[data-dashboard-tables]")?.parentElement).toBe(memory.parentElement);
    expect(suggestion.parentElement).toBe(memory);
    expect(refs.content.children).not.toContain(suggestion);
    expect(memory.querySelector("[data-guidance-trigger]")?.getAttribute("aria-expanded")).toBe("false");
    guidance.dispose();
    expect(memory.hidden).toBe(true);
    expect(memory.querySelector("[data-guidance-trigger]")).toBeNull();
    workspace.compactWidgets.dispose();
  });

  test("keeps the same account hosts above the composer while filtering and moves them into compact scrolling", () => {
    const h = createHomeWidgetsHarness(1555);
    const workspace = createDashboardWorkspace({ root: h.root, actions: {} });
    workspace.render(loaded);
    const body = h.root.querySelector(".home-workspace-body")!;
    const content = h.root.querySelector(".home-workspace-content")!;
    const accounts = h.root.querySelector(".home-account-cards")!;
    const back = h.createElement("button");
    workspace.calendarHost.append(back);
    const message = h.createElement("article");
    workspace.gmailHost.append(message);
    h.root.querySelector('[data-recent-filter="jobs"]')!.dispatch("click");
    workspace.render({ ...loaded, sessions: [] });
    expect(accounts.parentElement).toBe(body);
    expect(content.contains(accounts)).toBe(false);
    back.focus();
    h.resize(795);
    expect(accounts.parentElement).toBe(content);
    expect(h.documentRoot.activeElement).toBe(back);
    h.resize(796);
    expect(accounts.parentElement).toBe(body);
    expect(accounts.contains(back)).toBe(true);
    expect(accounts.contains(message)).toBe(true);
    expect(h.documentRoot.activeElement).toBe(back);
    workspace.compactWidgets.dispose();
  });

  test("short desktop scrolls approvals and accounts while keeping the full Recent list available", () => {
    const h = createHomeWidgetsHarness(844, true, 420);
    const workspace = createDashboardWorkspace({ root: h.root, actions: {} });
    const snapshot = { ...loaded, approvals: [{
      environmentId: "dev", sessionId: "session-one", requestId: "r1", approvalId: "a1",
      event: { name: "tool.approval.required", tool: "rss_news", approvalId: "a1" },
    }] };
    workspace.render(snapshot);
    const content = h.root.querySelector(".home-workspace-content")!;
    const dock = h.root.querySelector(".home-approval-dock")!;
    const action = h.createElement("button");
    workspace.gmailHost.append(action);
    action.focus();
    expect(content.contains(workspace.calendarHost)).toBe(true);
    expect(content.contains(action)).toBe(true);
    expect(content.querySelector('[data-recent-filter="jobs"]')).toBeTruthy();
    expect(dock.hidden).toBe(false);
    expect(content.contains(dock)).toBe(true);
    expect(dock.textContent).toContain("Approve");
    const approval = dock.querySelector(".home-approval");
    h.resize(844, 551);
    expect(content.contains(action)).toBe(false);
    expect(content.contains(dock)).toBe(false);
    expect(h.documentRoot.activeElement).toBe(action);
    const control = dock.querySelector(".approve")!;
    control.focus();
    h.resize(844, 550);
    expect(content.contains(action)).toBe(true);
    expect(content.contains(dock)).toBe(true);
    expect(h.documentRoot.activeElement).toBe(control);
    expect(dock.querySelector(".home-approval")).toBe(approval);
    workspace.compactWidgets.dispose();
    expect(h.accountsMedia.listeners.size).toBe(0);
  });

  test("shows only active automation runs with a direct Studio link", () => {
    const markup = renderDashboardAutomations([{ id: "automation-one", title: "Daily brief",
      latestRunId: "run-one", latestRunStatus: "running" }], "dev");
    expect(markup).toContain("Daily brief");
    expect(markup).toContain("Running · View live timeline");
    expect(markup).toContain("/automations?environment=dev&amp;automation=automation-one&amp;run=run-one");
    expect(renderDashboardAutomations([{ id: "automation-one", title: "Daily brief",
      latestRunId: "run-one", latestRunStatus: "pending" }], "dev"))
      .toContain("Queued · View live timeline");
    const unavailable = renderDashboardAutomations([{ id: "automation-one", title: "Daily brief",
      latestRunId: "run-one", latestRunStatus: "running" }], "dev", true);
    expect(unavailable).toContain("Automation status unavailable");
    expect(unavailable).toContain("Last seen Running · Open run");
    expect(unavailable).toContain('data-dashboard-action="refresh"');
    const { workspace, refs } = dashboardHarness();
    workspace.render({ ...loaded, environmentId: "dev", activeAutomations: [{
      id: "automation-one", title: "Daily brief", latestRunId: "run-one",
      latestRunStatus: "running",
    }] });
    expect(refs.automations.hidden).toBe(false);
    expect(refs.automations.innerHTML).toContain("Daily brief");
    workspace.render(loaded);
    expect(refs.automations.hidden).toBe(true);
  });

  test("keeps pending approvals beside the composer and removes the dock when they resolve", () => {
    const { workspace, refs } = dashboardHarness();
    refs.composer.innerHTML = "<form>Unsent draft</form>";
    const pending = {
      ...loaded,
      approvals: [
        {
          environmentId: "dev",
          sessionId: "session-one",
          requestId: "request-one",
          approvalId: "approval-one",
          event: {
            name: "tool.approval.required",
            tool: "system_command",
            approvalId: "approval-one",
            meta: { command: "echo hello" },
          },
        },
      ],
    };
    workspace.render(pending);
    expect(refs.dock.hidden).toBe(false);
    expect(refs.approvals.parentElement).toBe(refs.dock);
    expect(refs.approvals.textContent).toContain("Approve");
    const approval = refs.approvals.querySelector(".home-approval");
    workspace.render({
      ...pending,
      runs: [{ id: "new", title: "New activity", status: "succeeded" }],
    });
    expect(refs.approvals.querySelector(".home-approval")).toBe(approval);
    expect(refs.composer.innerHTML).toBe("<form>Unsent draft</form>");
    workspace.render(loaded);
    expect(refs.dock.hidden).toBe(true);
    expect(refs.approvals.hidden).toBe(true);
    workspace.render({ ...loaded, approvalsError: "Offline" });
    expect(refs.dock.hidden).toBe(true);
    expect(refs.approvals.parentElement).toBe(refs.content);
    expect(refs.approvals.textContent).toContain("Offline");
    workspace.render({ ...pending, composerAvailable: false });
    expect(refs.dock.hidden).toBe(true);
  });

  test("keeps the shared composer host and contents intact through card updates", () => {
    const { workspace, refs } = dashboardHarness();
    refs.composer.innerHTML = "<form data-existing-composer>Draft</form>";
    const composer = refs.composer.querySelector("[data-existing-composer]");
    const markup = refs.composer.innerHTML;
    workspace.render(loaded);
    workspace.render({
      ...loaded,
      sessions: [{ ...loaded.sessions[0], unreadCount: 0 }],
      runs: [{ id: "run-one", title: "Done", status: "succeeded" }],
    });
    expect(workspace.composerHost).toBe(refs.composer);
    expect(refs.composer.innerHTML).toBe(markup);
    expect(refs.composer.querySelector("[data-existing-composer]")).toBe(composer);
    expect(refs.conversations.innerHTML).toContain(
      'data-session-id="session-one"',
    );
    expect(refs.conversations.innerHTML).not.toContain("has-unread");
  });

  test("dispatches each click once with exact template or request identity", () => {
    const { workspace, click, actions } = dashboardHarness();
    workspace.render(loaded);
    workspace.render(loaded);
    click({ dashboardAction: "template", templateId: "learning" });
    expect(actions.createJob).toHaveBeenCalledExactlyOnceWith("learning");
    click({
      dashboardAction: "conversation",
      sessionId: "session-one",
      requestId: "request-one",
    });
    expect(actions.openConversation).toHaveBeenCalledExactlyOnceWith(
      "session-one",
      "request-one",
    );
    expect(actions.openJobs).not.toHaveBeenCalled();
    expect(actions.continueConversation).not.toHaveBeenCalled();
  });

  test("keeps header navigation without duplicated quick actions", () => {
    const { root, click, actions } = dashboardHarness();
    expect(root.innerHTML).not.toContain("home-shortcuts");
    expect(root.innerHTML).not.toContain('data-dashboard-action="attach"');
    expect(root.innerHTML).not.toContain('data-dashboard-action="create-job"');
    expect(root.innerHTML).not.toContain('data-dashboard-action="configuration"');
    click({ dashboardAction: "jobs" }, true);
    expect(actions.openJobs).not.toHaveBeenCalled();
    click({ dashboardAction: "conversations" });
    click({ dashboardAction: "jobs" });
    click({ dashboardAction: "refresh" });
    expect(actions.continueConversation).toHaveBeenCalledOnce();
    expect(actions.openJobs).toHaveBeenCalledOnce();
    expect(actions.refresh).toHaveBeenCalledOnce();
    expect(actions.createJob).not.toHaveBeenCalled();
    expect(actions.openConversation).not.toHaveBeenCalled();
  });

  test("onboarding hides Spark even when its asynchronous view unhides its own mount", () => {
    const passiveLearning = { mountHome: vi.fn() };
    const { workspace, refs } = dashboardHarness(passiveLearning);
    expect(passiveLearning.mountHome).toHaveBeenCalledExactlyOnceWith(refs.learningContent, expect.any(Function));
    workspace.render({ ...loaded, composerAvailable: false });
    refs.learningContent.hidden = false;
    expect(refs.learning.hidden).toBe(true);
    workspace.render(loaded);
    expect(refs.learning.hidden).toBe(false);
    workspace.render({ ...loaded, composerAvailable: false });
    expect(refs.learning.hidden).toBe(true);
  });

  test("Home reserves no row for a caption below the shared composer", () => {
    const { root, workspace, refs } = dashboardHarness();
    workspace.render(loaded);
    const rows = refs.composer.parentElement?.children.filter(child => typeof child !== "string");
    expect(rows).toEqual([refs.composer]);
    expect(root.textContent).not.toContain("Starts a new conversation");
  });

  test("unavailable composer and Jobs expose no usable controls or empty-state templates", () => {
    const { workspace, refs } = dashboardHarness();
    expect(refs.accounts.hidden).toBe(true);
    expect(workspace.gmailHost.parentElement).toBe(refs.accounts);
    expect(workspace.calendarHost.parentElement).toBe(refs.accounts);
    workspace.render({
      ...loaded,
      supportsSchedules: false,
      composerAvailable: false,
    });
    expect(refs.composer.hidden).toBe(true);
    expect(refs.setup.hidden).toBe(false);
    expect(refs.overview.hidden).toBe(true);
    expect(refs.accounts.hidden).toBe(true);
    expect(refs.activity.innerHTML).toBe("");
    expect(workspace.setupHost).toBe(refs.setup);
    expect(refs.activity.innerHTML).not.toContain("data-template-id");
    workspace.render(loaded);
    expect(refs.composer.hidden).toBe(false);
    expect(refs.setup.hidden).toBe(true);
    expect(refs.overview.hidden).toBe(false);
    expect(refs.accounts.hidden).toBe(false);
    workspace.render({ ...loaded, composerAvailable: false });
    expect(refs.accounts.hidden).toBe(true);
  });
});
