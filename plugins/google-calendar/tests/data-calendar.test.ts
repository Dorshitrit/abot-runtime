import { describe, expect, it, vi } from "vitest";
import { callCalendarRead, type CalendarReadContext } from "../source/calendar-mcp.js";
import { readUpcomingEvents } from "../source/home-upcoming.js";
import { calendarDayQuery, readCalendarDay } from "../source/home-day.js";
import { CALENDAR_MCP_RESOURCE } from "../account/oauth.cjs";

function fake(reply: (name: string, args: Record<string, unknown>) => unknown, asText = false) {
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    expect(url).toBe(CALENDAR_MCP_RESOURCE);
    expect(init?.redirect).toBe("error");
    const { method, params } = JSON.parse(String(init?.body));
    expect(method).toBe("tools/call");
    expect(new Headers(init?.headers).get("Mcp-Name")).toBe(params.name);
    const payload = reply(params.name, params.arguments);
    const result = asText ? { content: [{ type: "text", text: JSON.stringify(payload) }] } : { structuredContent: payload };
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  });
  return { token: "fixture-calendar-credential", fetchImpl, assertCurrent: vi.fn(), signal: new AbortController().signal };
}

function event(id: string, start: string, summary = id) {
  return { id, summary, start: start.includes("T") ? { dateTime: start } : { date: start } };
}
const free = { attendeeEmails: ["a@example.test", "b@example.test"], startTime: "2027-04-01T09:00", endTime: "2027-04-01T17:00", timeZone: "Europe/Paris" };

describe("Home day agenda", () => {
  it("reads the whole local DST day including earlier and overlapping events, with a continuation", async () => {
    const day = "2027-03-14", timeZone = "America/New_York";
    const ctx = fake((_name, args) => {
      expect(args).toMatchObject({ startTime: day + "T00:00:00", endTime: "2027-03-15T00:00:00", timeZone });
      if (args.pageToken) return {events: [event("late", "2027-03-15T03:59:00Z"), event("tomorrow", "2027-03-15T04:00:00Z")]};
      return {events: [
        event("early", "2027-03-14T05:10:00Z"),
        {...event("ongoing", "2027-03-14T04:50:00Z"), end: {dateTime: "2027-03-14T05:10:00Z"}},
        {...event("finished", "2027-03-14T04:50:00Z"), end: {dateTime: "2027-03-14T05:00:00Z"}},
        {...event("all-day", "2027-03-13"), end: {date: "2027-03-15"}},
        {...event("past-day", "2027-03-13"), end: {date: day}},
      ], nextPageToken:"another"};
    });
    const first = await readCalendarDay(ctx, calendarDayQuery({day, timeZone}));
    expect(first.events.map(e => e.id)).toEqual(["early","ongoing","all-day"]);
    const next = await readCalendarDay(ctx, calendarDayQuery({day,timeZone,pageToken:first.nextPageToken}));
    expect(next.events.map(e => e.id)).toEqual(["late"]);
    expect(ctx.fetchImpl).toHaveBeenCalledTimes(2);
  });
  it("rejects invalid date, time zone, and cursor before reading an account", () => {
    const query = {day:"2027-02-10", timeZone:"UTC"};
    for (const invalid of [{day:"2027-02-30"}, {day:"9999-12-31"}, {timeZone:"not/a-zone"}, {pageToken:" " }])
      expect(() => calendarDayQuery({...query, ...invalid})).toThrow();
  });
});

describe("Calendar read operations", () => {
  it("lists calendars with bounded details, validates result schemas, and requests only fixed tools", async () => {
    const ctx = fake((name, args) => {
      expect(name).toBe("list_calendars");
      expect(args).toEqual({ pageSize: 12 });
      return { calendars: [{ id: "a@example.test", summary: "Primary", description: "private" }], nextPageToken: "page-two" };
    }, true);
    const result = await callCalendarRead(ctx, "list_calendars", {});
    expect(result).toMatchObject({ calendars: [{ id: "a@example.test", title: "Primary" }], nextPageToken: "page-two", partial: true });
    expect(JSON.stringify(result)).not.toContain("private");
    const invalid = fake(() => ({ unknownServerData: "private" }));
    await expect(callCalendarRead(invalid, "list_events", {})).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("searches by query, preserving pagination and screening data returned by Google", async () => {
    const ctx = fake((name, args) => {
      expect(name).toBe("search_events");
      expect(args).toEqual({ query: "Planning", pageToken: "two", pageSize: 12 });
      return { events: [event("annual", "2027-05-01", "Planning")], nextPageToken: "three" };
    });
    expect(await callCalendarRead(ctx, "search_events", { query: "Planning", pageToken: "two" })).toMatchObject({
      events: [{ id: "annual", title: "Planning", start: "2027-05-01", allDay: true }], nextPageToken: "three",
    });
    const risky = fake(() => ({ events: [event("annual", "2027-05-01", ctx.token)] }));
    await expect(callCalendarRead(risky, "search_events", { query: "Planning" })).rejects.toMatchObject({ code: "content_blocked" });
    const noCall = fake(() => ({}));
    await expect(callCalendarRead(noCall, "search_events", { query: noCall.token })).rejects.toMatchObject({ code: "content_blocked" });
    await expect(callCalendarRead(noCall, "search_events", { query: "Planning", server: "elsewhere" })).rejects.toMatchObject({ code: "invalid_input" });
    expect(noCall.fetchImpl).not.toHaveBeenCalled();
  });

  it("limits event details and rejects a provider result for a different ID", async () => {
    const ctx = fake(() => ({ ...event("selected", "2027-05-01T10:30:00-05:00"), location: "Chicago", description: "<b>private</b>",
      htmlLink: "https://private.test", conferenceData: { codes: ["private"] }, attachments: ["private"] }));
    expect(await callCalendarRead(ctx, "get_event", { eventId: "selected" })).toMatchObject({ event: { location: "Chicago", descriptionOmitted: true } });
    expect(JSON.stringify(await callCalendarRead(ctx, "get_event", { eventId: "selected" }))).not.toContain("private");
    await expect(callCalendarRead(ctx, "get_event", { eventId: "different" })).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("accounts for omitted attendees, including a suggestion that checked nobody", async () => {
    const slots = [{ start: { dateTime: "2027-04-01T09:00:00+02:00" }, end: { dateTime: "2027-04-01T09:30:00+02:00" } }];
    const ctx = fake((name, args) => {
      expect(name).toBe("suggest_time");
      expect(args).toMatchObject({ ...free, preferences: { pageSize: 5 } });
      return { timeSlots: slots, omittedAttendees: ["B@example.test"] };
    });
    expect(await callCalendarRead(ctx, "suggest_time", free)).toMatchObject({ checkedAttendees: ["a@example.test"],
      omittedAttendees: ["b@example.test"], availabilityCheckedForAll: false, slots: [{ start: "2027-04-01T09:00:00+02:00" }] });
    const none = fake(() => ({ timeSlots: slots, omittedAttendees: free.attendeeEmails }));
    expect(await callCalendarRead(none, "suggest_time", free)).toMatchObject({ checkedAttendees: [], slots: [] });
    const wrong = fake(() => ({ omittedAttendees: ["foreign@example.test"] }));
    await expect(callCalendarRead(wrong, "suggest_time", free)).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("fails closed on elicitation or cancellation without exposing provider text or dispatching further calls", async () => {
    const controller = new AbortController();
    const ctx: CalendarReadContext = { ...fake(() => ({})), signal: controller.signal,
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(Response.json({ jsonrpc: "2.0", id: 1,
        result: { resultType: "input_required", inputRequests: { message: "private" } } })) };
    await expect(callCalendarRead(ctx, "list_calendars", {})).rejects.toMatchObject({ code: "approval_required", message: expect.not.stringContaining("private") });
    controller.abort();
    await expect(callCalendarRead(ctx, "list_calendars", {})).rejects.toMatchObject({ code: "cancelled" });
    expect(ctx.fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("Home upcoming events", () => {
  it("gets the next three across pages, calendar days, time offsets, and a distant appointment", async () => {
    const ctx = fake((name, args) => {
      expect(name).toBe("list_events");
      expect(args).toMatchObject({ orderBy: "startTime", eventType: expect.arrayContaining(["BIRTHDAY"]) });
      if (!args.endTime) return { timeZone: "America/Los_Angeles", events: [
        { id: "cancelled", status: "cancelled" }, event("past", "2026-11-29T00:15:00Z"),
        event("today", "2026-11-28"), event("timed", "2026-11-29T00:41:00Z"),
      ] };
      expect(args.endTime).toBe("9999-12-30T23:59:59");
      if (!args.pageToken) return { events: [event("timed", "2026-11-29T00:41:00Z")], nextPageToken: "next" };
      return { timeZone: "America/Los_Angeles", events: [event("timed", "2026-11-29T00:41:00Z"), event("distant", "2032-08-28")] };
    });
    const result = await readUpcomingEvents(ctx, new Date("2026-11-29T00:40:00Z"));
    expect(result.events.map(item => item.id)).toEqual(["today", "timed", "distant"]);
    expect(result.truncated).toBe(false);
  });

  it("stops within Google's default week when there are three upcoming events", async () => {
    const ctx = fake((_name, args) => {
      expect(args).not.toHaveProperty("endTime");
      return { events: [1, 2, 3].map(day => event("event" + day, "2027-04-0" + day + "T09:00:00Z")) };
    });
    const result = await readUpcomingEvents(ctx, new Date("2027-04-01T08:00:00Z"));
    expect(result).toMatchObject({ truncated: false, defaultWindowDays: 7 });
    expect(ctx.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 400, error: { code: -32602 }, limited: true },
    { status: 400, error: { code: 400, status: "INVALID_ARGUMENT" }, limited: true },
    { status: 400, error: { code: -32603 }, limited: false, code: "request_failed" },
    { status: 400, error: { code: -32021 }, limited: false, code: "approval_required" },
    { status: 403, error: { code: -32602 }, limited: false, code: "access_denied" },
  ])("preserves the default page only for explicit parameter rejection on expansion", async ({ status, error, limited, code }) => {
    const ctx = fake(() => ({ events: [event("near", "2027-04-01T09:00:00Z")] }));
    const normal = ctx.fetchImpl.getMockImplementation()!;
    ctx.fetchImpl.mockImplementationOnce(normal).mockResolvedValueOnce(Response.json({ jsonrpc: "2.0", id: 1, error }, { status }));
    const request = readUpcomingEvents(ctx, new Date("2027-04-01T08:00:00Z"));
    if (limited) await expect(request).resolves.toMatchObject({ events: [{ id: "near" }], truncated: true, defaultWindowDays: 7 });
    else await expect(request).rejects.toMatchObject({ code });
  });

  it("propagates invalid parameters on an extended continuation", async () => {
    const ctx = fake(() => ({}));
    ctx.fetchImpl.mockResolvedValueOnce(Response.json({jsonrpc: "2.0", id: 1, result: { structuredContent: {} }}))
      .mockResolvedValueOnce(Response.json({jsonrpc: "2.0", id: 1, result: { structuredContent: { nextPageToken: "c" } }}))
      .mockResolvedValueOnce(Response.json({jsonrpc: "2.0", id: 1, error: {code: -32602}}, { status: 400 }));
    await expect(readUpcomingEvents(ctx)).rejects.toMatchObject({code: "invalid_parameters"});
  });

  it("resolves a named-zone civil time, retains all-day end exclusivity, rejects time gaps", async () => {
    const named = { id: "named", start: { dateTime: "2027-11-07T01:30:00", timeZone: "America/New_York" } };
    const result = await callCalendarRead(fake(() => named), "get_event", { eventId: "named" });
    expect(result).toMatchObject({ event: { start: "2027-11-07T05:30:00.000Z", allDay: false } });
    const gap = { id: "gap", start: { dateTime: "2027-03-14T02:30:00", timeZone: "America/New_York" } };
    await expect(callCalendarRead(fake(() => gap), "get_event", { eventId: "gap" })).rejects.toMatchObject({ code: "invalid_response" });
    const days = { ...event("days", "2027-05-01"), end: { date: "2027-05-04" } };
    expect(await callCalendarRead(fake(() => days), "get_event", { eventId: "days" })).toMatchObject({ event: { allDay: true, end: "2027-05-04" } });
  });

  it("reports an incomplete scan when Google's cursor cycles", async () => {
    const ctx = fake(() => ({ events: [], nextPageToken: "same" }));
    expect(await readUpcomingEvents(ctx)).toMatchObject({ partial: true, truncated: true, events: [] });
    expect(ctx.fetchImpl).toHaveBeenCalledTimes(2);
  });
});
