import type { CalendarEvent } from "./calendar-event.js";
import { CalendarMcpError, hasGmailPageToken, isCalendarZone, isCivilDate } from "./calendar-fields.js";
import { callCalendarRead, type CalendarReadContext } from "./calendar-mcp.js";
import { CalendarHomeError } from "./home-error.js";

type DayRequest = { day?: unknown; timeZone?: unknown; pageToken?: unknown };

export function calendarDayQuery({ day, timeZone, pageToken }: DayRequest) {
  if (!isCivilDate(day) || day === "9999-12-31" || !isCalendarZone(timeZone))
    throw new CalendarHomeError(400, "Choose a valid calendar day and time zone.");
  if (pageToken !== undefined && !hasGmailPageToken(pageToken)) throw new CalendarHomeError(400, "Invalid calendar continuation.");
  // Advance the civil date, not the viewer's instant. A calendar day may be 23 or 25 hours.
  const nextDay = new Date(Date.parse(day + "T00:00:00Z") + 86_400_000).toISOString().slice(0, 10);
  return { day, startTime: day + "T00:00:00", endTime: nextDay + "T00:00:00", timeZone, pageToken };
}

function overlapsDay(event: CalendarEvent, day: string, localDay: Intl.DateTimeFormat) {
  if (event.allDay) return event.end ? event.start <= day && day < event.end : event.start === day;
  const start = Date.parse(event.start);
  const last = event.end ? Math.max(start, Date.parse(event.end) - 1) : start;
  return localDay.format(start) <= day && day <= localDay.format(last);
}

export async function readCalendarDay(context: CalendarReadContext, query: ReturnType<typeof calendarDayQuery>) {
  const { day, pageToken, ...range } = query;
  const result = await callCalendarRead(context, "list_events", { ...range, ...(pageToken ? { pageToken } : {}) });
  if (!("events" in result) || !result.events) throw new CalendarMcpError("invalid_response");
  if (pageToken && result.nextPageToken === pageToken) throw new CalendarMcpError("invalid_response");
  const localDay = new Intl.DateTimeFormat("sv-SE", { timeZone: range.timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return { events: result.events.filter(event => overlapsDay(event, day, localDay)), nextPageToken: result.nextPageToken,
    partial: result.partial, truncated: result.truncated };
}
