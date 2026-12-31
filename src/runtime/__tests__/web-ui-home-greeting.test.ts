import { afterEach, describe, expect, test, vi } from "vitest";
// @ts-expect-error Browser-only component has no declaration surface.
import { renderHomeGreeting } from "../../web-ui/app/components/dashboard/greeting.js";
import { createHomeWidgetsHarness } from "./support/home-widgets-harness.js";

function greetingRoot() {
  const { source, viewport } = createHomeWidgetsHarness();
  Object.assign(viewport, { setTimeout, clearTimeout });
  return source;
}

afterEach(() => vi.useRealTimers());

describe("Home greeting", () => {
  test("keeps the English greeting and the saved name and day in the chosen zone until a new render", () => {
    vi.useFakeTimers({ now: new Date("2026-12-29T22:59:59Z") });
    const root = greetingRoot();
    renderHomeGreeting(root, new Date(), {
      firstName: "דור <b>", preferredLanguage: "he", timeZone: "Asia/Jerusalem",
    });
    expect(root.querySelector("h1")?.textContent).toBe("Good evening, דור <b>.");
    expect(root.querySelector("h1")?.querySelector("b")).toBeNull();
    expect(root.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-30");
    renderHomeGreeting(root);
    vi.advanceTimersByTime(1_000);
    expect(root.querySelector("h1")?.textContent).not.toContain("דור");
    expect(vi.getTimerCount()).toBe(1);
  });

  test.each(["he", "ja", "ar", "fr"])("ignores the agent reply language %s with and without a name", preferredLanguage => {
    vi.useFakeTimers({ now: new Date(2026, 11, 29, 18) });
    const root = greetingRoot();
    renderHomeGreeting(root, new Date(), { preferredLanguage, firstName: " Dor " });
    expect(root.querySelector("h1")?.textContent).toBe("Good evening, Dor.");
    renderHomeGreeting(root, new Date(), { preferredLanguage });
    expect(root.querySelector("h1")?.textContent).toBe("Good evening.");
  });

  test("uses the local clock and updates a visible Home only on the next boundary", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 29, 11, 59, 59) });
    const root = greetingRoot();
    renderHomeGreeting(root);
    expect(root.querySelector("h1")?.textContent).toBe("Good morning.");
    expect(root.querySelector("time")?.textContent).toContain("Tuesday, December 29");
    const date = root.querySelector("time");
    renderHomeGreeting(root);
    expect(root.querySelector("time")).toBe(date);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1_000);
    expect(root.querySelector("h1")?.textContent).toBe("Good afternoon.");
    vi.advanceTimersByTime(6 * 3_600_000);
    expect(root.querySelector("h1")?.textContent).toBe("Good evening.");
    vi.advanceTimersByTime(6 * 3_600_000);
    expect(root.querySelector("time")?.getAttribute("datetime")).toBe("2026-12-30");
    expect(root.querySelector("time")?.textContent).toContain("Wednesday, December 30");
    vi.advanceTimersByTime(5 * 3_600_000);
    expect(root.querySelector("h1")?.textContent).toBe("Good morning.");
  });

  test("ends pending updates when the page is removed", () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 29, 11, 59, 59) });
    const root = greetingRoot();
    renderHomeGreeting(root);
    root.remove();
    vi.advanceTimersByTime(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
