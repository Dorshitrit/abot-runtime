import { afterEach, expect, test, vi } from "vitest";
import { createHomeWidgetsHarness } from "../../../src/runtime/__tests__/support/home-widgets-harness.js";
// @ts-expect-error Browser-only Home widget layout.
import { createCompactHomeLayout } from "../../../src/web-ui/app/components/dashboard/compact-layout.js";
// @ts-expect-error Bundled browser entry point.
import { mountHome } from "../home-ui/feature.js";
// @ts-expect-error Bundled calendar event presentation.
import { eventWhen } from "../home-ui/tile.js";

const home = { active: true, visible: true, environment: "dev" };
const setupUrl = "https://console.cloud.google.com/auth/overview/personal?clientType=desktop&isAgent=true";
const connected = { available: true, connected: true, identity: "calendar-a", setupUrl, phase: "idle" };
const events = [
  { id: "a", title: "<b>Design review</b>", start: "2027-01-04T16:00:00Z", end: "2027-01-04T17:00:00Z", allDay: false },
  { id: "b", title: "Lunch", start: "2027-01-05T12:30:00+02:00", allDay: false },
  { id: "c", title: "Holiday", start: "2027-01-06", end: "2027-01-07", allDay: true },
];
const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).forEach(undo => undo()); vi.unstubAllGlobals(); vi.useRealTimers(); });

function surface(width = 1600) {
  const harness = createHomeWidgetsHarness(width);
  const widgets = createCompactHomeLayout({ root: harness.root, content: harness.content });
  const api = { status: vi.fn().mockResolvedValue(connected), upcoming: vi.fn().mockResolvedValue({ events, partial: true }),
    day: vi.fn(), connect: vi.fn(), cancel: vi.fn().mockResolvedValue({}), disconnect: vi.fn().mockResolvedValue({}) };
  const service = mountHome({ overview: harness.content, widgets, api });
  widgets.setEnabled(true);
  cleanup.push(() => { service.update({ ...home, active: false }); widgets.dispose(); });
  const panel = harness.content.querySelector(".google-calendar-home-tile")!;
  return { ...harness, service, api, panel };
}

test("wide Calendar highlights the next event and separates disconnect confirmation from the provider link", async () => {
  const { service, api, panel } = surface();
  expect(api.upcoming).not.toHaveBeenCalled();
  service.update(home);
  await vi.waitFor(() => expect(panel.querySelectorAll("li")).toHaveLength(2));
  expect(panel.querySelector(".calendar-next-event")?.textContent).toContain("Design review");
  expect(panel.textContent).toContain("<b>Design review</b>");
  expect(panel.querySelector("b")).toBeNull();
  expect(panel.textContent).toContain("Google may omit some events.");
  expect(panel.textContent).toContain("All day");
  const link = panel.querySelector("a")!;
  expect(link.getAttribute("href")).toBe("https://calendar.google.com/calendar/");
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noopener noreferrer");
  api.status.mockResolvedValue({ ...connected, connected: false, identity: null });
  panel.querySelector("details")!.open = true;
  panel.querySelector(".home-account-menu-action")!.dispatch("click");
  expect(api.disconnect).not.toHaveBeenCalled();
  panel.querySelector(".home-account-danger")!.dispatch("click");
  expect(panel.textContent).not.toContain("Design review");
  await vi.waitFor(() => expect(panel.querySelector(".home-account-connect")?.getAttribute("aria-label")).toBe("Connect Google Calendar"));
  expect(panel.querySelector(".home-account-connect")?.textContent).toBe("Connect");
  expect(panel.querySelector(".home-account-detail")?.textContent).toBe("Read-only access to your calendar.");
  expect(api.disconnect).toHaveBeenCalledWith("calendar-a");
});

test("the narrow Home card opens its own connection wizard and displays upcoming events after connecting", async () => {
  const { service, api, button, dialog, documentRoot, panel } = surface(800);
  api.status.mockResolvedValueOnce({ ...connected, connected: false, identity: null });
  service.update(home);
  await vi.waitFor(() => expect(panel.hidden).toBe(false));
  expect(button("google-calendar")).toBeNull();
  expect(panel.textContent).toContain("No calendar connected");
  panel.querySelector(".home-account-connect")!.dispatch("click");
  expect(dialog()).toBeNull();
  const wizard = documentRoot.body.querySelector(".google-calendar-setup")!;
  expect(wizard.querySelector("h2")?.textContent).toBe("Connect Google Calendar");
  expect(wizard.querySelector("[data-permission]")?.textContent).toContain("read-only Google Calendar");
  wizard.querySelector("[data-close]")!.dispatch("click");
  service.update({ ...home, environment: "second" });
  await vi.waitFor(() => expect(panel.textContent).toContain(events[2].title));
  expect(panel.querySelector(".calendar-next-event")).not.toBeNull();
});

test("Calendar distinguishes a limited preview from an empty calendar and keeps the day agenda available", async () => {
  const { service, api, panel } = surface(800);
  const empty = { events: [], partial: true };
  api.upcoming.mockResolvedValue(empty);
  service.update(home);
  await vi.waitFor(() => expect(panel.textContent).toContain("No events to display"));
  const notice = "Google may omit some events.";
  expect(panel.textContent).toContain(notice);
  expect(panel.querySelector(".calendar-open-day")).not.toBeNull();
  api.upcoming.mockResolvedValue({ ...empty, partial: false });
  service.update({ ...home, environment: "another" });
  await vi.waitFor(() => expect(panel.textContent).toContain("No upcoming events."));
  expect(panel.textContent).not.toContain(notice);
});

test("all-day ranges keep their civil endpoints and timed events include the viewer's zone", () => {
  const utc = new Intl.DateTimeFormat(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" });
  expect(eventWhen({ allDay: true, start: "2026-03-08", end: "2026-03-09" }))
    .toBe(utc.format(new Date("2026-03-08T00:00:00Z")) + " · All day");
  expect(eventWhen({ allDay: true, start: "2026-03-08", end: "2026-03-11" }))
    .toBe(utc.formatRange(new Date("2026-03-08Z"), new Date("2026-03-10Z")) + " · All day");
  const zone = new Intl.DateTimeFormat(undefined, {timeZoneName:"short"}).formatToParts(new Date(events[1].start))
    .find(part => part.type === "timeZoneName")!.value;
  expect(eventWhen(events[1])).toContain(zone);
});

test("a busy agenda includes earlier events, loads further pages, and returns focus to the day action", async () => {
  const {service, api, panel, documentRoot} = surface();
  const rows = Array.from({length:8}, (_, i) => ({
    id: "event" + i, title: "Meeting " + i, start: "2027-01-04T" + String(8+i).padStart(2,"0") + ":00:00Z", allDay: false,
  }));
  api.day.mockResolvedValueOnce({events:rows, nextPageToken:"next", partial:true})
    .mockResolvedValueOnce({events:[rows[7], events[0]], partial:true});
  service.update(home);
  await vi.waitFor(() => expect(panel.querySelector(".calendar-next-event")).not.toBeNull());
  expect(api.day).not.toHaveBeenCalled();
  panel.querySelector(".calendar-open-day")!.dispatch("click");
  await vi.waitFor(() => expect(panel.querySelectorAll("li")).toHaveLength(8));
  expect(panel.className.split(" ")).toContain("home-account-expanded");
  expect(panel.textContent).toContain("Meeting 0");
  expect(documentRoot.activeElement?.dataset.calendarControl).toBe("back");
  panel.querySelector('[data-calendar-control="more"]')!.dispatch("click");
  await vi.waitFor(() => expect(panel.querySelectorAll("li")).toHaveLength(9));
  expect(api.day).toHaveBeenLastCalledWith("calendar-a", expect.objectContaining({pageToken:"next"}), expect.any(AbortSignal));
  panel.querySelector('[data-calendar-control="back"]')!.dispatch("click");
  expect(panel.className.split(" ")).not.toContain("home-account-expanded");
  expect(documentRoot.activeElement?.dataset.calendarControl).toBe("day");
});

test("leaving Home aborts an opened agenda before a delayed response can be shown", async () => {
  const {service, api, panel} = surface();
  let resolve!: (data: unknown) => void;
  api.day.mockImplementation(() => new Promise(done => { resolve = done; }));
  service.update(home);
  await vi.waitFor(() => expect(panel.querySelector(".calendar-next-event")).not.toBeNull());
  panel.querySelector(".calendar-open-day")!.dispatch("click");
  expect(panel.textContent).toContain("Loading day agenda");
  service.update({...home, active:false});
  expect(api.day.mock.calls[0][2].aborted).toBe(true);
  resolve({events:[{...events[0], title:"Retired detail"}]});
  service.update(home);
  await vi.waitFor(() => expect(panel.querySelector(".calendar-next-event")).not.toBeNull());
  expect(panel.textContent).not.toContain("Retired detail");
});

test("finishing a day read preserves the open disconnect confirmation and its keyboard focus", async () => {
  const { service, api, panel, documentRoot } = surface();
  let resolveDay!: (data: unknown) => void;
  api.day.mockImplementation(() => new Promise(done => { resolveDay = done; }));
  service.update(home);
  await vi.waitFor(() => expect(panel.querySelector(".calendar-next-event")).not.toBeNull());
  panel.querySelector(".calendar-open-day")!.dispatch("click");
  const menu = panel.querySelector("details")!;
  menu.open = true;
  menu.querySelector(".home-account-menu-action")!.dispatch("click");
  const cancel = menu.querySelector(".home-account-cancel")!;
  expect(documentRoot.activeElement).toBe(cancel);
  resolveDay({ events: [events[1]], partial: true });
  await vi.waitFor(() => expect(panel.querySelector(".calendar-day-events")?.textContent).toContain("Lunch"));
  expect(panel.querySelector("details") === menu).toBe(true);
  expect(menu.open).toBe(true);
  expect(menu.querySelector(".home-account-confirm")?.hidden).toBe(false);
  expect(documentRoot.activeElement).toBe(cancel);
  cancel.dispatch("click");
  expect(menu.open).toBe(false);
  expect(documentRoot.activeElement).toBe(menu.querySelector("summary"));
  expect(api.disconnect).not.toHaveBeenCalled();
});

test("a different account or an inactive Home retires the open confirmation", async () => {
  vi.useFakeTimers();
  const { service, api, panel } = surface();
  service.update(home);
  await vi.advanceTimersByTimeAsync(0);
  const first = panel.querySelector("details")!;
  first.open = true;
  first.querySelector(".home-account-menu-action")!.dispatch("click");
  api.status.mockResolvedValue({ ...connected, identity: "calendar-b" });
  await vi.advanceTimersByTimeAsync(15_000);
  const second = panel.querySelector("details")!;
  expect(second === first).toBe(false);
  expect(second.open).toBe(false);
  expect(second.querySelector(".home-account-confirm")!.hidden).toBe(true);
  first.querySelector(".home-account-danger")!.dispatch("click");
  expect(api.disconnect).not.toHaveBeenCalled();

  second.open = true;
  second.querySelector(".home-account-menu-action")!.dispatch("click");
  service.update({ ...home, active: false });
  expect(panel.hidden).toBe(true);
  expect(panel.querySelector("details")).toBeNull();
  service.update(home);
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.querySelector("details")?.open).toBe(false);
  expect(panel.querySelector(".home-account-confirm")?.hidden).toBe(true);
});

test("discards late calendar results on account changes, reports partial coverage and clears old errors", async () => {
  vi.useFakeTimers();
  const { service, api, panel } = surface();
  let finish!: (payload: unknown) => void;
  api.upcoming.mockImplementationOnce(() => new Promise(done => { finish = done; }));
  service.update(home);
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.textContent).toContain("Loading upcoming events");
  service.update({ ...home, visible: false });
  expect(panel.hidden).toBe(true);
  api.status.mockResolvedValue({ ...connected, identity: "calendar-b" });
  api.upcoming.mockResolvedValueOnce({ events: [], partial: true, truncated: true, horizonEnd: "9999-12-30T00:00:00Z" });
  service.update(home);
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.textContent).toContain("More events may be available");
  finish({ events, partial: false });
  await Promise.resolve();
  expect(panel.textContent).not.toMatch(/9999|Design review/);
  expect(api.upcoming).toHaveBeenLastCalledWith("calendar-b", expect.any(AbortSignal));
  api.upcoming.mockRejectedValueOnce(new Error("Temporarily unavailable"));
  service.update({ ...home, environment: "other" });
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.textContent).toContain("Temporarily unavailable");
  await vi.advanceTimersByTimeAsync(299_999);
  expect(api.upcoming).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(panel.querySelectorAll("li")).toHaveLength(2);
  expect(panel.textContent).not.toMatch(/More events may be available|Temporarily unavailable/);
});

test("Calendar cancels its own pending consent when the Home workspace closes", async () => {
  const { service, api, panel, documentRoot } = surface();
  api.status.mockResolvedValue({ ...connected, connected: false, phase: "pending" });
  api.connect.mockResolvedValue({ attemptId: "calendar-attempt", authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth?state=demo" });
  service.update(home);
  await vi.waitFor(() => expect(panel.querySelector(".home-account-connect")?.getAttribute("aria-label")).toBe("Connect Google Calendar"));
  panel.querySelector("button")!.dispatch("click");
  const wizard = documentRoot.body.querySelector(".google-calendar-setup")!;
  wizard.querySelector("[data-file-step]")!.dispatch("click");
  const file = wizard.querySelector("[data-file]")!;
  Object.assign(file, {files:[new File(['{"installed":{"client_id":"demo.apps.googleusercontent.com"}}'], "desktop.json")]});
  file.dispatch("change");
  const next = wizard.querySelector("[data-continue]")!;
  await vi.waitFor(() => expect(next.disabled).toBe(false));
  next.dispatch("click");
  await vi.waitFor(() => expect(api.status).toHaveBeenCalledWith(undefined, "calendar-attempt"));
  service.update({ ...home, active: false });
  expect(api.cancel).toHaveBeenCalledWith("calendar-attempt");
  expect(documentRoot.body.querySelector(".google-calendar-setup")).toBeNull();
});
