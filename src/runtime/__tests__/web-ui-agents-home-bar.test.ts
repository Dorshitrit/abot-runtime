import { describe, expect, test, vi } from "vitest";
import { FakeElement, type FakeDocument } from "./support/fake-element.js";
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
