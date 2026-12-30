import { describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only module has no declaration surface.
import { createDashboardWorkspace } from "../../web-ui/app/components/dashboard/workspace.js";
import { createHomeWidgetsHarness } from "./support/home-widgets-harness.js";

const loaded = {
  composerAvailable: true, environmentId: "dev", supportsSchedules: true,
  sessions: [
    { id: "latest", title: "שיחה חדשה", updatedAt: "600" },
    { id: "older", title: "Third", updatedAt: 400 },
    { id: "oldest", title: "Oldest", updatedAt: 100, unreadCount: 2 },
    { id: "latest", title: "Duplicate", updatedAt: 200 },
  ],
  runs: [
    { id: "job", title: "Job with chat", status: "succeeded", scheduledAt: 500,
      finishedAt: 900, sessionId: "latest", requestId: "request-one" },
    { id: "pending", title: "Pending job", status: "pending", scheduledAt: 300 },
  ],
};

function createHome(width = 1555) {
  const harness = createHomeWidgetsHarness(width);
  const actions = {
    continueConversation: vi.fn(), openJobs: vi.fn(), createJob: vi.fn(),
    openConversation: vi.fn(), refresh: vi.fn(),
  };
  const view = createDashboardWorkspace({ root: harness.root, actions });
  view.render(loaded);
  const node = (selector: string) => harness.root.querySelector(selector)!;
  const filter = (value: string) => node(`[data-recent-filter="${value}"]`);
  const titles = () => harness.root.querySelectorAll(".home-row-title").map(title => title.textContent);
  return { ...harness, view, actions, node, filter, titles };
}

describe("Home Recent", () => {
  test("interleaves four distinct recent rows by schedule and chat time, preserving exact targets", () => {
    const h = createHome();
    expect(h.node("[data-dashboard-activity]").hidden).toBe(true);
    expect(h.titles()).toEqual(["שיחה חדשה", "Job with chat", "Third", "Pending job"]);
    expect(h.node(".home-row-title").getAttribute("dir")).toBe("auto");
    expect(h.node(".home-unread-count").textContent).toBe("2");
    expect(h.root.querySelectorAll(".home-row-resume")).toHaveLength(1);
    h.node(".home-row-resume").dispatch("click");
    h.node('[data-run-id="job"]').dispatch("click");
    expect(h.actions.openConversation.mock.calls).toEqual([["latest", undefined], ["latest", "request-one"]]);
    h.node('[data-run-id="pending"]').dispatch("click");
    h.node('[data-dashboard-action="conversations"]').dispatch("click");
    h.node('[data-dashboard-action="jobs"]').dispatch("click");
    expect(h.actions.openJobs).toHaveBeenCalledTimes(2);
    expect(h.actions.continueConversation).toHaveBeenCalledOnce();
    h.view.compactWidgets.dispose();
  });

  test("preserves the active filter and keyboard focus through refresh, resetting the view across environments", () => {
    const h = createHome();
    h.filter("chats").focus();
    h.filter("chats").dispatch("click");
    expect(h.titles()).toEqual(["שיחה חדשה", "Third", "Oldest"]);
    expect(h.documentRoot.activeElement).toBe(h.filter("chats"));
    h.view.render({ ...loaded, sessions: loaded.sessions.slice(1) });
    expect(h.filter("chats").getAttribute("aria-pressed")).toBe("true");
    expect(h.documentRoot.activeElement).toBe(h.filter("chats"));
    h.filter("jobs").dispatch("click");
    expect(h.titles()).toEqual(["Job with chat", "Pending job"]);
    expect(h.root.querySelector(".home-row-resume")).toBeNull();
    h.view.render({ ...loaded, environmentId: "prod", supportsSchedules: false });
    expect(h.filter("all").getAttribute("aria-pressed")).toBe("true");
    expect(h.filter("jobs").disabled).toBe(true);
    expect(h.node('[data-dashboard-action="jobs"]').disabled).toBe(true);
    expect(h.titles()).toEqual(["שיחה חדשה", "Third", "Oldest"]);
    h.view.compactWidgets.dispose();
  });

  test("retains read outages outside the cutoff, refresh failures and successful empty-state actions", () => {
    const h = createHome();
    h.view.render({
      ...loaded, activityError: "private error",
      sessionOverview: { sessions: loaded.sessions, unreadCount: 42, hasUnavailableReadState: true },
    });
    expect(h.root.querySelector(".home-unread-count")).toBeNull();
    expect(h.root.textContent).toContain("Unread status unavailable");
    expect(h.root.textContent).not.toContain("private error");
    h.node('[data-dashboard-action="refresh"]').dispatch("click");
    expect(h.actions.refresh).toHaveBeenCalledOnce();
    h.view.render({ ...loaded, runs: [], loadingActivity: true });
    expect(h.node("[data-dashboard-conversations]").getAttribute("aria-busy")).toBe("true");
    expect(h.root.querySelector("[data-template-id]")).toBeNull();
    h.view.render({ ...loaded, runs: [] });
    h.filter("jobs").dispatch("click");
    h.node('[data-template-id="learning"]').dispatch("click");
    expect(h.actions.createJob).toHaveBeenCalledExactlyOnceWith("learning");
    h.view.compactWidgets.dispose();
  });

  test("resizes without cloning rows, keeping both compact dialogs current and actionable", () => {
    const h = createHome();
    h.filter("jobs").dispatch("click");
    h.resize(795);
    expect(h.root.querySelector("[data-recent-filter]")).toBeNull();
    expect(h.view.compactWidgets.open("activity")).toBe(true);
    expect(h.dialog()?.contains(h.node("[data-dashboard-activity]"))).toBe(true);
    const run = { ...loaded.runs[0], id: "next-job", title: "Updated run", requestId: "next-request" };
    h.view.render({ ...loaded, runs: [run] });
    expect(h.root.querySelectorAll(".home-activity-row")).toHaveLength(1);
    h.node(".home-activity-row").dispatch("click");
    expect(h.actions.openConversation).toHaveBeenCalledExactlyOnceWith("latest", "next-request");
    expect(h.view.compactWidgets.open("conversations")).toBe(true);
    h.node(".home-recent-row").dispatch("click");
    expect(h.actions.openConversation).toHaveBeenLastCalledWith("latest", undefined);
    h.resize(796);
    expect(h.dialog()?.open).toBe(false);
    expect(h.titles()).toEqual(["Updated run"]);
    expect(h.node("[data-dashboard-activity]").textContent).toBe("");
    h.resize(795);
    expect(h.view.compactWidgets.open("activity")).toBe(true);
    h.resize(796);
    expect(h.documentRoot.activeElement).toBe(h.filter("jobs"));
    h.view.compactWidgets.dispose();
  });
});
