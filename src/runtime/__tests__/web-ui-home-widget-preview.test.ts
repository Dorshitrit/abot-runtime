import { describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createHomeWidgetCard } from "../../web-ui/app/components/dashboard/widget-card.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { dashboardWidgetSummaries } from "../../web-ui/app/components/dashboard/widget-summaries.js";
// @ts-expect-error Browser-only JavaScript module has no declaration surface.
import { createDashboardWorkspace } from "../../web-ui/app/components/dashboard/workspace.js";
import { createHomeWidgetsHarness, type HomeWidgetElement } from "./support/home-widgets-harness.js";

function createCard(id = "conversations", label = "Conversations") {
  const harness = createHomeWidgetsHarness();
  const card = createHomeWidgetCard({ documentRoot: harness.documentRoot, id, label, icon: id });
  harness.root.append(card.button);
  return { ...harness, button: card.button as HomeWidgetElement, render: card.render as (summary: unknown) => void };
}

const sessions = [
  { id: "old", title: "Older unread chat", updatedAt: 1000, unreadCount: 7 },
  { id: "latest", title: "Latest chat", updatedAt: 3000, unreadCount: 2 },
  { id: "middle", title: "Previous chat", updatedAt: 2000, unreadCount: 0 },
];

describe("Home widget read-only previews", () => {
  test("escapes titles, details and accessible icon labels without creating active markup", () => {
    const h = createCard();
    const title = '<script>alert("title")</script>';
    const detail = '<img src=x onerror="alert(1)">';
    const label = '" onmouseover="alert(2)" <unsafe> & unread';
    h.render({ title, detail, preview: { kind: "rows", items: [
      { title, detail, indicator: { icon: "unread", label, tone: "active" } },
    ] } });
    expect(h.button.querySelector(".home-widget-item-title")?.textContent).toBe(title);
    expect(h.button.querySelector(".home-widget-meta")?.textContent).toBe(detail);
    expect(h.button.querySelector(".home-widget-item-title")?.attributes.get("title")).toBe(title);
    expect(h.button.querySelector('[role="img"]')?.attributes.get("aria-label")).toBe(label);
    expect(h.button.querySelector("script")).toBeNull();
    expect(h.button.querySelector("img")).toBeNull();
    expect(h.button.querySelector("[onmouseover]")).toBeNull();
    expect(h.button.attributes.get("aria-description")).toContain(label);
  });

  test("keeps the same focused button and activation listener while its preview changes", () => {
    const h = createCard();
    const activated = vi.fn();
    const summary = dashboardWidgetSummaries({ sessions }).conversations;
    h.button.addEventListener("click", activated);
    h.render(summary);
    h.button.focus();
    const firstRow = h.button.querySelector(".home-widget-row");
    h.render(summary);
    expect(h.button.querySelector(".home-widget-row")).toBe(firstRow);
    h.render(dashboardWidgetSummaries({ sessions: [
      { id: "new", title: "New chat", updatedAt: 4000, unreadCount: 1 },
    ] }).conversations);
    expect(h.root.querySelector('[data-home-widget="conversations"]')).toBe(h.button);
    expect(h.documentRoot.activeElement).toBe(h.button);
    expect(h.button.textContent).toContain("New chat");
    h.button.dispatch("click");
    expect(activated).toHaveBeenCalledOnce();
  });

  test("shows the two most recent conversations while the global badge includes older unread replies", () => {
    const h = createCard();
    h.render(dashboardWidgetSummaries({ sessions }).conversations);
    const rows = h.button.querySelectorAll(".home-widget-row");
    expect(rows.map((row) => row.querySelector(".home-widget-item-title")?.textContent))
      .toEqual(["Latest chat", "Previous chat"]);
    expect(h.button.textContent).not.toContain("Older unread chat");
    expect(rows[0]?.querySelector('[role="img"]')?.attributes.get("aria-label")).toBe("2 unread messages");
    expect(rows[1]?.querySelector('[role="img"]')).toBeNull();
    const badge = h.button.querySelector(".home-widget-badge")!;
    expect(badge.hidden).toBe(false);
    expect(badge.querySelector('[role="img"]')?.attributes.get("aria-label"))
      .toBe("9 unread messages in all conversations");
    h.render(dashboardWidgetSummaries({ sessionOverview: { sessions, unreadCount: 12 } }).conversations);
    expect(badge.textContent).toBe("12");
  });

  test("loading and refresh failures clear stale healthy previews and badges", () => {
    const healthy = { sessions, runs: [{ id: "run", title: "Report", status: "succeeded", scheduledAt: 3000 }],
      approvals: [{ event: { name: "tool.approval.required", tool: "write_file", meta: { path: "report.txt" } } }] };
    const cases = [
      ["conversations", "sessionsError", "Status unavailable"],
      ["conversations", "loadingSessions", "Loading"],
      ["activity", "activityError", "Status unavailable"],
      ["activity", "loadingActivity", "Loading"],
      ["approvals", "approvalsError", "Status unavailable"],
      ["approvals", "loadingApprovals", "Loading"],
    ] as const;
    for (const [id, flag, status] of cases) {
      const h = createCard(id);
      h.render(dashboardWidgetSummaries(healthy)[id]);
      expect(h.button.querySelector(".home-widget-symbol")).not.toBeNull();
      h.render(dashboardWidgetSummaries({ ...healthy, [flag]: true })[id]);
      expect(h.button.querySelector(".home-widget-status")?.textContent).toBe(status);
      expect(h.button.querySelector(".home-widget-symbol")).toBeNull();
      expect(h.button.querySelector(".home-widget-badge")?.hidden).toBe(true);
    }
  });

  test("activity previews distinguish running, completed and failed outcomes with accessible symbols", () => {
    const cases = [["running", "Running", "active"], ["succeeded", "Completed", "success"], ["failed", "Failed", "failed"]];
    for (const [status, label, tone] of cases) {
      const h = createCard("activity");
      const runs = [
        { id: "old", title: "Older job", scheduledAt: 1000, status: "succeeded" },
        { id: "new", title: "Latest job", scheduledAt: 3000, status },
        { id: "second", title: "Previous job", scheduledAt: 2000, status: "pending" },
      ];
      h.render(dashboardWidgetSummaries({ runs }).activity);
      const rows = h.button.querySelectorAll(".home-widget-row");
      expect(rows).toHaveLength(2);
      expect(rows[0]?.querySelector(".home-widget-item-title")?.textContent).toBe("Latest job");
      expect(rows[0]?.querySelector('[role="img"]')?.attributes.get("aria-label")).toBe(label);
      expect(rows[0]?.querySelector('[role="img"]')?.dataset.tone).toBe(tone);
      expect(rows[1]?.querySelector('[role="img"]')?.attributes.get("aria-label")).toBe("Waiting to run");
    }
  });

  test("approval previews show the tool and target, falling back to the conversation when target is absent", () => {
    const h = createCard("approvals");
    const approvals = [
      { sessionId: "one", event: { name: "tool.approval.required", tool: "write_file", meta: { path: "/reports/draft.txt" } } },
      { sessionId: "two", event: { name: "tool.approval.required", tool: "exec" } },
      { sessionId: "three", event: { name: "tool.approval.required", tool: "web_fetch" } },
    ];
    const snapshot = { approvals, sessions: [{ id: "two", displayName: "Budget review" }] };
    for (const [index, tool, detail] of [[0, "file writer", "/reports/draft.txt"], [1, "terminal", "Budget review"]]) {
      h.render(dashboardWidgetSummaries(snapshot, undefined, index).approvals);
      const rows = h.button.querySelectorAll(".home-widget-row");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.querySelector(".home-widget-item-title")?.textContent).toBe(tool);
      expect(rows[0]?.querySelector(".home-widget-meta")?.textContent).toBe(detail);
      expect(rows[0]?.querySelector('[role="img"]')?.attributes.get("aria-label")).toBe("Awaiting approval");
      expect(h.button.querySelector(".home-widget-badge")?.textContent).toBe("3");
    }
  });

  test("compact preview and the borrowed approval panel agree after navigation, reordering and reopening", () => {
    const h = createHomeWidgetsHarness(640);
    const decideApproval = vi.fn();
    const workspace = createDashboardWorkspace({ root: h.root, actions: { decideApproval } });
    const approvals = ["first", "second", "third"].map((id) => ({
      environmentId: "dev", sessionId: id, requestId: "request-" + id, approvalId: "approval-" + id,
      event: { name: "tool.approval.required", tool: "write_file", meta: { path: id + ".txt" } },
    }));
    const snapshot = { approvals, sessions: [], runs: [], composerAvailable: true };
    workspace.render(snapshot);
    const preview = h.button("approvals")!;
    expect(preview.querySelectorAll(".home-widget-row")).toHaveLength(1);
    expect(preview.textContent).toContain("first.txt");
    workspace.compactWidgets.open("approvals");
    h.dialog()!.querySelector('[aria-label="Next approval"]')!.dispatch("click");
    expect(preview.textContent).toContain("second.txt");
    expect(preview.textContent).not.toContain("first.txt");
    workspace.compactWidgets.close();
    workspace.render({ ...snapshot, approvals: [approvals[1], approvals[0], approvals[2]] });
    expect(preview.textContent).toContain("second.txt");
    workspace.compactWidgets.open("approvals");
    expect(h.dialog()!.querySelectorAll(".home-approval")).toHaveLength(1);
    h.dialog()!.querySelector(".approve")!.dispatch("click");
    expect(decideApproval).toHaveBeenCalledExactlyOnceWith(approvals[1], true);
    workspace.compactWidgets.dispose();
  });

  test("renders Spark metrics and the active automation without losing accessible status", () => {
    const h = createCard("learning", "ABot Spark");
    const indicator = { icon: "success", label: "4 memories", tone: "success", value: 4 };
    h.render({ title: "Spark", preview: { kind: "metrics", items: [{ label: "Memories", indicator }] } });
    expect(h.button.querySelector(".home-widget-metric")?.textContent).toBe("4Memories");
    expect(h.button.attributes.get("aria-description")).toContain("4 memories");
    h.render(dashboardWidgetSummaries({ activeAutomations: [{ title: "Daily briefing" }, { title: "Backup" }] }).automations);
    expect(h.button.querySelector(".home-widget-automation")?.textContent).toContain("Daily briefing");
    expect(h.button.querySelector('[role="img"]')?.attributes.get("aria-label")).toBe("2 automations in progress");
    expect(h.button.querySelector(".home-widget-metric")).toBeNull();
  });
});
