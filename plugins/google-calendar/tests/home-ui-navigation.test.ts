import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHomeWidgetsHarness } from "../../../src/runtime/__tests__/support/home-widgets-harness.js";
import type { FakeElement } from "../../../src/runtime/__tests__/support/model-setup-wizard-harness.js";
// @ts-expect-error Bundled browser widget layout.
import { createCompactHomeLayout } from "../../../src/web-ui/app/components/dashboard/compact-layout.js";
// @ts-expect-error Bundled browser entry point.
import { mountHome as mountGmail } from "../../gmail/home-ui/feature.js";
// @ts-expect-error Bundled browser entry point.
import { mountHome as mountCalendar } from "../home-ui/feature.js";

const home = { active: true, visible: true, environment: "dev" };
const away = { ...home, active: false };
const hidden = { ...home, visible: false };
const account = { available: true, connected: true, identity: "personal-a" };
const fiveMinutes = 300_000;
const settle = () => vi.advanceTimersByTimeAsync(0);

function confirmDisconnect(panel: FakeElement) {
  panel.querySelector("details")!.open = true;
  panel.querySelector(".home-account-menu-action")!.dispatch("click");
  panel.querySelector(".home-account-danger")!.dispatch("click");
}

function deferredResult() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>(done => { resolve = done; });
  return { promise, resolve };
}

// Deliver advisory events between two mock browser windows without starting a native channel.
function broadcastBetweenTabs() {
  const listeners = new Set<Channel>();
  class Channel extends EventTarget {
    onmessage?: (event: MessageEvent) => void;
    constructor(readonly name: string) { super(); listeners.add(this); }
    postMessage(data: unknown) {
      for (const channel of listeners) {
        if (channel === this || channel.name !== this.name) continue;
        const event = new MessageEvent("message", { data });
        channel.dispatchEvent(event);
        channel.onmessage?.(event);
      }
    }
    close() { listeners.delete(this); }
  }
  return Channel;
}

const cards = [
  { name: "Gmail", id: "gmail", mount: mountGmail, selector: ".gmail-home-tile", method: "inbox",
    result: (subject: string) => ({ messages: [{ id: "m1", threadId: "t1", subject }], partial: false }) },
  { name: "Calendar", id: "google-calendar", mount: mountCalendar, selector: ".google-calendar-home-tile", method: "upcoming",
    result: (title: string) => ({ events: [{ id: "e1", title, start: "2026-12-02T12:00:00Z" }], partial: false }) },
];

describe.each(cards)("$name Home preview", ({ mount, selector, method, result }) => {
  const cleanup: (() => void)[] = [];
  beforeEach(() => { vi.useFakeTimers({ now: new Date("2026-11-28T08:00:00Z") }); });
  afterEach(() => { cleanup.splice(0).forEach(fn => fn()); vi.useRealTimers(); });

  function setup(width = 1600, Channel?: ReturnType<typeof broadcastBetweenTabs>) {
    const { root, content, viewport } = createHomeWidgetsHarness(width);
    if (Channel) Object.assign(viewport, { BroadcastChannel: Channel });
    const widgets = createCompactHomeLayout({ root, content });
    const status = vi.fn().mockResolvedValue(account);
    const read = vi.fn().mockResolvedValue(result("Original preview"));
    const disconnect = vi.fn().mockResolvedValue({});
    const api = { status, [method]: read, disconnect };
    const service = mount({ overview: content, widgets, api });
    widgets.setEnabled(true);
    cleanup.push(() => { service.update(away); widgets.dispose(); });
    return { service, status, read, disconnect, panel: content.querySelector(selector)! };
  }

  it("reuses a preview across fast navigation and tab switches, then refreshes only when visible and due", async () => {
    const { service, status, read, panel } = setup();
    service.update(home);
    await settle();
    for (const next of [away, hidden, away, hidden]) {
      service.update(next);
      expect(panel.hidden).toBe(true);
      service.update(home);
      await settle();
      expect(panel.textContent).toContain("Original preview");
    }
    await vi.advanceTimersByTimeAsync(fiveMinutes - 1);
    expect(read).toHaveBeenCalledOnce();
    service.update(hidden);
    const statusWhileHidden = status.mock.calls.length;
    await vi.advanceTimersByTimeAsync(fiveMinutes);
    expect(status).toHaveBeenCalledTimes(statusWhileHidden);
    expect(read).toHaveBeenCalledOnce();

    const nextPreview = deferredResult();
    read.mockReturnValueOnce(nextPreview.promise);
    service.update(home);
    await settle();
    expect(panel.textContent).toContain("Original preview");
    expect(read).toHaveBeenCalledTimes(2);
    nextPreview.resolve(result("Updated preview"));
    await settle();
    expect(panel.textContent).toContain("Updated preview");
  });

  it("joins the unfinished read and verifies the local identity before revealing its result", async () => {
    const { service, read, status, panel } = setup();
    const preview = deferredResult();
    read.mockReturnValueOnce(preview.promise);
    service.update(home);
    await settle();
    service.update(away);
    const recheck = deferredResult();
    status.mockReturnValueOnce(recheck.promise);
    service.update(home);
    preview.resolve(result("First account summary"));
    await settle();
    expect(panel.textContent).not.toContain("First account summary");
    recheck.resolve(account);
    await settle();
    expect(panel.textContent).toContain("First account summary");
    expect(read).toHaveBeenCalledOnce();
  });

  it("clears the narrow card while rechecking a returning viewer's connection", async () => {
    const { service, status, read, panel } = setup(800);
    service.update(home);
    await settle();
    expect(panel.textContent).toContain("Original preview");
    service.update(hidden);
    const recheck = deferredResult();
    status.mockReturnValueOnce(recheck.promise);
    service.update(home);
    await settle();
    expect(panel.hidden).toBe(true);
    expect(panel.textContent).not.toContain("Original preview");
    recheck.resolve({ available: true, connected: false });
    await settle();
    expect(panel.querySelector(".home-account-connect")).not.toBeNull();
    expect(read).toHaveBeenCalledOnce();
  });

  it("spaces automatic attempts five minutes apart after a failed read, including on re-entry", async () => {
    const { service, read, panel } = setup();
    read.mockRejectedValueOnce(new Error("Temporary failure"));
    service.update(home);
    await settle();
    expect(panel.textContent).toContain("Temporary failure");
    service.update(away);
    service.update(home);
    await vi.advanceTimersByTimeAsync(fiveMinutes - 1);
    expect(read).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(15_001);
    expect(read).toHaveBeenCalledTimes(2);
    expect(panel.textContent).toContain("Original preview");
  });

  it("discards old rows on an account switch and removes the new preview immediately on disconnect", async () => {
    const { service, read, status, disconnect, panel } = setup();
    service.update(home);
    await settle();
    service.update(hidden);
    status.mockResolvedValue({ ...account, identity: "personal-b" });
    const replacement = deferredResult();
    read.mockReturnValueOnce(replacement.promise);
    service.update(home);
    await settle();
    expect(panel.textContent).not.toContain("Original preview");
    expect(read.mock.calls.map(([identity]) => identity)).toEqual(["personal-a", "personal-b"]);
    replacement.resolve(result("Replacement preview"));
    await settle();
    expect(panel.textContent).toContain("Replacement preview");
    const disconnected = deferredResult();
    disconnect.mockReturnValueOnce(disconnected.promise);
    status.mockResolvedValue({ available: true, connected: false });
    confirmDisconnect(panel);
    expect(panel.textContent).not.toContain("Replacement preview");
    disconnected.resolve({});
    await settle();
    service.update(away);
    service.update(home);
    await settle();
    expect(panel.querySelector(".home-account-connect")).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("removes a disconnected account's preview in a second visible tab", async () => {
    const Channel = broadcastBetweenTabs();
    const first = setup(1600, Channel);
    const second = setup(800, Channel);
    first.service.update(home);
    second.service.update(home);
    await settle();
    expect(second.panel.textContent).toContain("Original preview");

    first.status.mockResolvedValue({ available: true, connected: false });
    const confirmation = deferredResult();
    second.status.mockReturnValue(confirmation.promise);
    confirmDisconnect(first.panel);
    await settle();
    expect(second.panel.textContent).not.toContain("Original preview");
    confirmation.resolve({ available: true, connected: false });
    await settle();
    expect(second.panel.querySelector(".home-account-connect")).not.toBeNull();
    expect(second.read).toHaveBeenCalledOnce();
  });

  it("separates environments even if their local status reports the same identity", async () => {
    const { service, read, panel } = setup();
    service.update(home);
    await settle();
    const replacement = deferredResult();
    read.mockReturnValueOnce(replacement.promise);
    service.update({ ...home, environment: "other" });
    expect(panel.textContent).not.toContain("Original preview");
    await settle();
    expect(read).toHaveBeenCalledTimes(2);
    replacement.resolve(result("Other environment"));
    await settle();
    expect(panel.textContent).toContain("Other environment");
  });
});
