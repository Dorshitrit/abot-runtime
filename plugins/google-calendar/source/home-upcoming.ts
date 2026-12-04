import type { CalendarEvent } from "./calendar-event.js";
import { callCalendarRead, type CalendarReadContext } from "./calendar-mcp.js";
import { CalendarMcpError } from "./calendar-fields.js";

// A far ISO civil bound avoids Google's implicit seven-day window. Page limits,
// not the distance to the next event, bound network work. Google orders by start.
const LAST_CIVIL_END = "9999-12-30T23:59:59";
const PAGE_LIMIT = 5;
const DISPLAY_LIMIT = 3;

function calendarDay(instant: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const field = (key: string) => parts.find(p => p.type === key)?.value;
  return field("year") + "-" + field("month") + "-" + field("day");
}

function compareStarts(a: CalendarEvent, b: CalendarEvent, zone: string): number {
  if (!a.allDay && !b.allDay) return Date.parse(a.start) - Date.parse(b.start);
  const dateA = a.allDay ? a.start : calendarDay(Date.parse(a.start), zone);
  const dateB = b.allDay ? b.start : calendarDay(Date.parse(b.start), zone);
  return dateA.localeCompare(dateB) || Number(b.allDay) - Number(a.allDay);
}

export async function readUpcomingEvents(context: CalendarReadContext, now = new Date()) {
  let pageToken: string | undefined;
  let limited = false;
  let extended = false;
  let extendedPageRead = false;
  let timeZone: string | undefined;
  const seenPages = new Set<string>();
  const candidates = new Map<string, CalendarEvent>();
  for (let scan = 0; scan < PAGE_LIMIT; scan++) {
    let result: Awaited<ReturnType<typeof callCalendarRead>>;
    try {
      result = await callCalendarRead(context, "list_events", {
        ...(extended ? { endTime: LAST_CIVIL_END } : {}), ...(pageToken ? { pageToken } : {}),
      });
    } catch (error) {
      // Only the end bound changed between the accepted default first page
      // and the first extended page. Never recover from authority or transport errors.
      if (!extended || extendedPageRead || !(error instanceof CalendarMcpError) || error.code !== "invalid_parameters") throw error;
      limited = true;
      break;
    }
    if (extended) extendedPageRead = true;
    if (!("events" in result) || !result.events) throw new CalendarMcpError("invalid_response");
    if (result.timeZone && timeZone && result.timeZone !== timeZone) throw new CalendarMcpError("invalid_response");
    timeZone ??= result.timeZone;
    for (const event of result.events) {
      const zone = timeZone ?? event.timeZone;
      if (event.allDay && !zone) throw new CalendarMcpError("invalid_response");
      const upcoming = event.allDay ? event.start >= calendarDay(now.getTime(), zone!) : Date.parse(event.start) >= now.getTime();
      if (upcoming) candidates.set(event.id, event);
    }
    limited ||= result.truncated;
    pageToken = result.nextPageToken;
    if (candidates.size >= DISPLAY_LIMIT || (extended && !pageToken)) break;
    if (scan + 1 === PAGE_LIMIT || (pageToken && seenPages.has(pageToken))) { limited = true; break; }
    if (!pageToken) {
      extended = true;
      seenPages.clear();
      continue;
    }
    seenPages.add(pageToken);
  }
  const zone = timeZone ?? [...candidates.values()].find(event => event.allDay && event.timeZone)?.timeZone ?? "UTC";
  const events = [...candidates.values()].sort((a, b) => compareStarts(a, b, zone)).slice(0, DISPLAY_LIMIT);
  return { events, partial: true, truncated: limited, timeZone,
    ...(extendedPageRead ? { horizonEnd: LAST_CIVIL_END } : { defaultWindowDays: 7 }) };
}
