import { describe, expect, test, vi } from "vitest";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
// @ts-expect-error Browser-only module.
import { createAgentRailPlacement } from "../../web-ui/app/components/agents/rail-placement.js";
// @ts-expect-error Browser-only module.
import { createAgentHomeBar, projectAgentBar } from "../../web-ui/app/components/agents/home-bar.js";
// @ts-expect-error Browser-only module.
import { agentPopupPosition } from "../../web-ui/app/components/agents/bar-popovers.js";
// @ts-expect-error Browser-only module.
import { renderAgentButton } from "../../web-ui/app/components/agents/appearance.js";

const agent = (id: string) => ({ id, status: "active", definition: { name: id }, workStatus: "idle" });
const coordinator = { ...agent("abot"), definition: { name: "ABot" } };
const archived = { ...agent("Archived agent"), status: "archived" };
const createdAt = "2026-11-19T10:00:00.000Z";

describe("Home agent bar", () => {
  test("one agent has a direct chat action and a timestamp only for a known public reply", () => {
    const single = { single: true };
    const fresh = renderAgentButton(coordinator, single);
    expect(fresh).toContain("Start chat");
    expect(fresh).toContain("is-ready");
    expect(fresh).toContain("Ready");
    expect(renderAgentButton({ ...coordinator, workStatus: "working" })).not.toContain("is-ready");
    expect(fresh).not.toContain("agents-latest");
    const previous = { ...coordinator, latestAgentMessage: "הנה העדכון <safe>" };
    expect(renderAgentButton(previous, single)).not.toContain("<time");
    const read = renderAgentButton({ ...previous, latestAgentMessageAt: createdAt }, single);
    expect(read).toContain("Open chat");
    expect(read).toContain('<bdi dir="auto">הנה העדכון &lt;safe&gt;</bdi>');
    expect(read).toContain(`datetime="${createdAt}"`);
    const unread = renderAgentButton({ ...previous, latestUnreadReply: { text: "New reply", createdAt } }, single);
    expect(unread).toContain("is-unread");
    expect(unread).toContain("New reply");
    expect(unread).not.toContain("הנה");
    expect(renderAgentButton(previous)).not.toContain("agents-latest");
  });

  test("the bar shows plain text, preserves mixed-language content and escapes the result", () => {
    const latestAgentMessage = "## **כתבות**\n\n1. [ABot שוב כאן](https://example.org/story) עם `קוד` <script>";
    const preview = renderAgentButton({ ...coordinator, latestAgentMessage }, { single: true });
    expect(preview).toContain('<bdi dir="auto">כתבות · ABot שוב כאן עם קוד &lt;script&gt;</bdi>');
    expect(preview).not.toMatch(/example.org|<script>|\*\*/);
    const running = renderAgentButton({ ...coordinator, latestAgentMessage, hasWork: true, workStatus: "working",
      mission: { id: "job", objective: "Compare sources", status: "active" } }, { single: true });
    expect(running).toContain("Compare sources");
    expect(running).not.toContain("כתבות");
  });

  test("review opens the owning conversation and never grants approval on Home", () => {
    const waiting = { ...coordinator, workStatus: "awaiting_approval", mission: { status: "active", id: "m" } };
    const markup = renderAgentButton(waiting, { single: true });
    expect(markup).toContain("Review");
    expect(markup).toContain("Waiting for approval");
    expect(markup).toContain('data-agent-id="abot"');
    expect(markup).not.toContain("data-agent-approval");
    expect(renderAgentButton({ ...waiting, workStatus: "awaiting_user_decision" }, { single: true }))
      .toContain("Waiting for your decision");
  });

  test.each([[320, 2], [500, 3], [1200, 4]])("reserves overflow space without losing urgent tasks at %i px", (width, count) => {
    const waiting = (id: string) => ({
      ...agent(id), workStatus: "awaiting_approval", mission: { status: "active", id },
      approvalAttention: { targets: [{ agentId: id, agentName: id, missionId: id }] },
    });
    const roster = [agent("one"), agent("two"), coordinator, waiting("three"), waiting("four"),
      agent("five"), waiting("six"), waiting("seven"), archived];
    const snapshot = JSON.stringify(roster);
    const model = projectAgentBar(roster, width);
    const shown = ["abot", "three", "four", "six", "seven"].slice(0, count);
    expect(model.shown.map(({ id }: { id: string }) => id)).toEqual(shown);
    expect(model.archived).toBe(true);
    expect(model.available).not.toContain(archived);
    expect(model.overflowCount).toBe(8 - count);
    for (const id of ["three", "four", "six", "seven"]) {
      expect(model.attention.includes(`data-agent-id="${id}"`)).toBe(!shown.includes(id));
    }
    expect(JSON.stringify(roster)).toBe(snapshot);
  });
});

function mountedBar() {
  const documentRoot = Object.assign({ activeElement: null } as unknown as FakeDocument, {
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
  });
  const viewport = { innerHeight: 600, addEventListener: vi.fn(), removeEventListener: vi.fn() };
  class BarRoot extends FakeElement {
    clientWidth = 320;
    getBoundingClientRect = () => ({ top: 20, bottom: 88, height: 68 });
    override set innerHTML(markup: string) {
      // The shared HTML fixture has no SVG parser, layout or classList.
      super.innerHTML = markup.replace(/<svg[^>]*>.*?<\/svg>/g, "");
      Object.assign(this.querySelector(".agents-bar")!, { classList: { toggle: vi.fn() } });
      Object.assign(this.querySelector(".agents-bar-popup")!, { style: {}, scrollHeight: 180 });
    }
  }
  const root = new BarRoot("div", documentRoot);
  const bar = createAgentHomeBar({ root, viewport, documentRoot });
  const find = (selector: string) => root.querySelector(selector)!;
  return { bar, root, find, documentRoot };
}

describe("Home agent controls", () => {
  test("chat anchors use the current bar portrait or the overflow control for hidden agents", () => {
    const { bar, find } = mountedBar();
    expect(bar.anchorFor("abot")).toBeNull();
    bar.renderCatalog([coordinator, agent("one"), agent("two"), agent("three")]);
    const portrait = find('[data-agent-id="abot"]').querySelector(".agents-orb");
    expect(portrait).toBeTruthy();
    expect(bar.anchorFor("abot")).toBe(portrait);
    const extra = find(".agents-bar-overflow");
    extra.dispatch("click");
    expect(bar.anchorFor("two")).toBe(extra);
    bar.renderCatalog([coordinator, agent("two")]);
    expect(bar.anchorFor("abot")).not.toBe(portrait);
    expect(bar.anchorFor("two")).toBe(find('[data-agent-id="two"]').querySelector(".agents-orb"));
    expect(bar.anchorFor("one")).toBeNull();
  });

  test("hover previews public replies and current work without acknowledging it", () => {
    const { bar, find } = mountedBar();
    bar.renderCatalog([{
      ...coordinator, workStatus: "working", hasWork: true,
      mission: { id: "m", status: "active", objective: "Not the update" },
      latestAgentMessage: "Latest reply",
      latestWorkUpdate: { text: "Finished the first step", missionId: "m", createdAt },
    }, agent("two")]);
    const tooltip = Object.assign(find(".agents-hover"), { style: {}, scrollHeight: 80, offsetWidth: 120 });
    const button = Object.assign(find('[data-agent-id="abot"]'), { getBoundingClientRect: () => ({ left: 0, width: 130 }) });
    bar.hover("abot", button);
    expect(bar.isOpen()).toBe(true);
    expect(tooltip.textContent).toContain("Latest reply");
    expect(tooltip.textContent).toContain("Finished the first step");
    expect(tooltip.textContent).not.toContain("Not the update");
    bar.hideHover();
    expect(bar.isOpen()).toBe(false);
    expect(button.getAttribute("aria-describedby")).toBeNull();
  });

  test("archives stay accessible when every agent is archived, including after polling", () => {
    const { bar, find } = mountedBar();
    bar.renderCatalog([coordinator]);
    const more = find('[data-bar-popup="more"]');
    expect(more.hidden).toBe(true);
    expect(find('[data-agents-action="create"]').isBlocked()).toBe(false);
    bar.renderCatalog([archived]);
    expect(more.hidden).toBe(false);
    more.dispatch("click");
    bar.renderCatalog([archived]);
    const archive = find('[data-agents-action="archived"]');
    expect(archive.isBlocked()).toBe(false);
    archive.dispatch("click");
    expect(bar.isOpen()).toBe(false);
  });

  test("all agents, open windows and keyboard focus survive a live catalog refresh", () => {
    const { bar, root, find, documentRoot } = mountedBar();
    const roster = [coordinator, agent("one"), agent("two"), agent("three")];
    bar.renderCatalog(roster);
    bar.setOpen(["three"]);
    const extra = find(".agents-bar-overflow");
    expect(extra.textContent).toBe("+2");
    extra.dispatch("click");
    expect(bar.isOpen()).toBe(true);
    expect(find(".agents-directory").querySelectorAll("button")).toHaveLength(4);
    const target = find('[data-agent-id="three"]');
    expect(target.getAttribute("aria-pressed")).toBe("true");
    target.focus();
    bar.renderCatalog([...roster, agent("four")]);
    expect(documentRoot.activeElement).toBe(find('[data-agent-id="three"]'));
    root.listeners.get("keydown")![0]!({ key: "Escape", stopPropagation: vi.fn() });
    expect(documentRoot.activeElement).toBe(extra);
    expect(bar.isOpen()).toBe(false);
    expect(extra.getAttribute("aria-expanded")).toBe("false");
  });

  test("activity opens public updates, keeps focus by entry and routes clicks by agent", () => {
    const { bar, find, documentRoot } = mountedBar();
    const update = { createdAt, text: "Working", id: "u" };
    bar.renderCatalog([{ ...coordinator, recentWorkUpdates: [update] }]);
    find('[data-bar-popup="activity"]').dispatch("click");
    find(".agents-activity-item").focus();
    bar.renderCatalog([{ ...coordinator, recentWorkUpdates: [update, { ...update, id: "a" }] }]);
    expect(documentRoot.activeElement?.dataset.activityId).toBe("u");
    expect(documentRoot.activeElement?.dataset.agentId).toBe("abot");
    documentRoot.activeElement!.dispatch("click");
    expect(bar.isOpen()).toBe(false);
  });

  test.each([[30, 600], [420, 540], [55, 130], [-20, 320]])("keeps popovers in visible Home bounds at y = %i", (top, bottom) => {
    const bounds = { top: 10, bottom, height: bottom - 10 };
    const row = { top, bottom: top + 68, height: 68 };
    const placement = agentPopupPosition(bounds, row, 500);
    expect(top + placement.top).toBeGreaterThanOrEqual(bounds.top);
    expect(top + placement.top + Math.min(placement.maxHeight, 500)).toBeLessThanOrEqual(bottom);
  });
});

test("moving the roster restores the same agent or its overflow control after buttons are replaced", () => {
  const { root, bar, documentRoot, find } = mountedBar();
  const desktop = { matches: true, addEventListener: vi.fn() };
  Object.assign(documentRoot, {
    documentElement: new FakeElement("html", documentRoot),
    defaultView: { matchMedia: () => desktop, MutationObserver: class { observe() {} } },
  });
  class Host extends FakeElement {
    prepend(node: FakeElement) {
      // A real DOM move blurs the focused descendant before the new layout renders.
      if (node.contains(documentRoot.activeElement)) documentRoot.activeElement = null;
      this.append(node);
    }
  }
  const rail = new Host("section", documentRoot);
  rail.setAttribute("data-rail-agents", "");
  let agents = [coordinator];
  const view = {
    root: new Host("section", documentRoot), barRoot: root, dismissBar: bar.dismiss,
    refreshBar: () => bar.renderCatalog(agents), focusAgent: bar.focusAgent,
  };
  const placement = createAgentRailPlacement({ rail, view, isHome: () => true, onLayoutChange: vi.fn() });
  placement.sync(true);
  const original = find('[data-agent-id="abot"]');
  original.focus();
  desktop.matches = false;
  placement.sync(true);
  expect(find('[data-agent-id="abot"]')).not.toBe(original);
  expect(documentRoot.activeElement).toBe(find('[data-agent-id="abot"]'));
  desktop.matches = true;
  placement.sync(true);
  expect(documentRoot.activeElement).toBe(find('[data-agent-id="abot"]'));

  agents = [coordinator, agent("one"), agent("two"), agent("three")];
  view.refreshBar();
  find('[data-agent-id="three"]').focus();
  desktop.matches = false;
  placement.sync(true);
  expect(documentRoot.activeElement).toBe(find(".agents-bar-overflow"));
  expect(documentRoot.activeElement?.isBlocked()).toBe(false);

  const outside = new FakeElement("button", documentRoot);
  outside.setAttribute("data-agent-id", "abot");
  outside.focus();
  desktop.matches = true;
  placement.sync(true);
  expect(documentRoot.activeElement).toBe(outside);
});

function railFixture(dataset: { agentId?: string; agentsAction?: string } = { agentId: "abot" }) {
  const desktop = { matches: true, addEventListener: vi.fn() };
  const navigation = { navigation: "labels" };
  const button = { dataset };
  let click!: (event: object) => Promise<void>;
  let environment = "dev";
  let home = false;
  const activate = vi.fn(() => { home = true; return true; });
  const prepareHome = vi.fn(async (): Promise<null | (() => boolean)> => activate);
  const showConversations = vi.fn(() => true);
  const onAction = vi.fn();
  const barRoot = { parentElement: null as object | null, contains: (value: object) => value === button };
  const host = () => ({ prepend() { barRoot.parentElement = this; } });
  const rail = {
    ...host(), hidden: true, addEventListener: (_name: string, callback: typeof click) => { click = callback; },
    ownerDocument: {
      documentElement: { dataset: navigation },
      defaultView: { matchMedia: () => desktop, MutationObserver: class { observe() {} } },
    },
  };
  const view = { root: host(), barRoot, refreshBar: vi.fn(), dismissBar: vi.fn() };
  const placement = createAgentRailPlacement({
    rail, view, prepareHome, showConversations, isHome: () => home, onAction, getEnvironmentId: () => environment, onLayoutChange: vi.fn(),
  });
  return {
    rail, view, activate, prepareHome, showConversations, onAction, placement, desktop, navigation,
    press() { return click({ target: { closest: () => button } }); },
    switchEnvironment() { environment = "prod"; },
  };
}

test("only one roster moves between the labeled rail and Home when the layout changes", () => {
  const { rail, view, placement, desktop, navigation } = railFixture();
  expect(placement.sync(true)).toBe(true);
  expect(view.barRoot.parentElement).toBe(rail);
  expect(rail.hidden).toBe(false);
  placement.sync(true);
  expect(view.refreshBar).toHaveBeenCalledOnce();
  navigation.navigation = "icons";
  expect(placement.sync(true)).toBe(false);
  expect(view.barRoot.parentElement).toBe(view.root);
  expect(rail.hidden).toBe(true);
  navigation.navigation = "labels";
  desktop.matches = false;
  expect(placement.sync(true)).toBe(false);
  desktop.matches = true;
  expect(placement.sync(false)).toBe(false);
  expect(placement.sync(true)).toBe(true);
});

test("a rail agent opens in place without preparing a Home transition", async () => {
  const h = railFixture();
  await h.press();
  expect(h.showConversations).not.toHaveBeenCalled();
  h.placement.sync(true);
  h.showConversations.mockReturnValueOnce(false);
  await h.press();
  expect(h.onAction).not.toHaveBeenCalled();
  await h.press();
  expect(h.showConversations).toHaveBeenCalledTimes(2);
  expect(h.onAction).toHaveBeenCalledOnce();
  expect(h.prepareHome).not.toHaveBeenCalled();
  expect(h.activate).not.toHaveBeenCalled();
});

test("rail management actions honor navigation guards and abort stale selections before changing workspace", async () => {
  const h = railFixture({ agentsAction: "create" });
  h.placement.sync(true);
  h.prepareHome.mockResolvedValueOnce(null);
  await h.press();
  expect(h.onAction).not.toHaveBeenCalled();
  const pending = h.press();
  h.switchEnvironment();
  await pending;
  expect(h.activate).not.toHaveBeenCalled();
  expect(h.onAction).not.toHaveBeenCalled();
  await h.press();
  expect(h.activate).toHaveBeenCalledOnce();
  expect(h.onAction).toHaveBeenCalledOnce();
  await h.press();
  expect(h.onAction).toHaveBeenCalledTimes(2);
  expect(h.prepareHome).toHaveBeenCalledTimes(3);
});
