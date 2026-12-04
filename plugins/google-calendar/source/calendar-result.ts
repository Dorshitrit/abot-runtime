import { CalendarMcpError, checkedText, hasGmailPageToken, isCalendarEmail, isCalendarId, isCalendarTimestamp, isCalendarZone, isRecord, screenCalendarText } from "./calendar-fields.js";
import { calendarMoment, projectCalendarEvent } from "./calendar-event.js";
import { PAGE_SIZE, type CalendarOperation } from "./calendar-read-input.js";

function rows(raw: Record<string, unknown>, key: string, limit: number, clipped: { truncated: boolean }): unknown[] {
  const value = raw[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new CalendarMcpError("invalid_response");
  if (value.length > limit) clipped.truncated = true;
  return value.slice(0, limit);
}

function page(raw: Record<string, unknown>, token: string) {
  if (raw.nextPageToken === undefined || raw.nextPageToken === "") return {};
  if (!hasGmailPageToken(raw.nextPageToken)) throw new CalendarMcpError("invalid_response");
  screenCalendarText(raw.nextPageToken, token);
  return { nextPageToken: raw.nextPageToken };
}

function projectFreeTime(raw: Record<string, unknown>, args: Record<string, unknown>, token: string, clipped: { truncated: boolean }) {
  const attendees = args.attendeeEmails as string[];
  const absent = raw.omittedAttendees ?? [];
  if (!Array.isArray(absent) || absent.length > attendees.length) throw new CalendarMcpError("invalid_response");
  const omitted = new Set<string>();
  for (const item of absent) {
    if (!isCalendarEmail(item)) throw new CalendarMcpError("invalid_response");
    const requested = attendees.find(email => email.toLowerCase() === item.toLowerCase());
    if (!requested) throw new CalendarMcpError("invalid_response");
    screenCalendarText(requested, token);
    omitted.add(requested.toLowerCase());
  }
  const checkedAttendees = attendees.filter(email => !omitted.has(email.toLowerCase()));
  const slots = rows(raw, "timeSlots", 5, clipped).map(item => {
    if (!isRecord(item)) throw new CalendarMcpError("invalid_response");
    const start = item.start === undefined ? item.startTime : calendarMoment(item.start).value;
    const end = item.end === undefined ? item.endTime : calendarMoment(item.end).value;
    if (!isCalendarTimestamp(start, true) || !isCalendarTimestamp(end, true) || Date.parse(end) <= Date.parse(start)) {
      throw new CalendarMcpError("invalid_response");
    }
    return { start, end };
  });
  return { checkedAttendees, omittedAttendees: attendees.filter(email => omitted.has(email.toLowerCase())),
    availabilityCheckedForAll: omitted.size === 0, slots: checkedAttendees.length ? slots : [] };
}

export function projectCalendarResult(operation: CalendarOperation, args: Record<string, unknown>, raw: Record<string, unknown>,
  token: string) {
  const clipped = { truncated: false };
  const base = { partial: true, source: "untrusted_google_calendar", coverage: "data_accessible_without_google_approval" };
  if (operation === "get_event") {
    if (raw.id !== args.eventId) throw new CalendarMcpError("invalid_response");
    if (raw.status === "cancelled") return { ...base, operation, cancelled: true, truncated: false };
    const event = projectCalendarEvent(raw, token, clipped, true);
    return { ...base, operation, event, truncated: clipped.truncated };
  }
  const resultFields = { list_events: ["events", "summary", "description", "timeZone", "accessRole", "updated", "defaultReminders", "nextPageToken"],
    search_events: ["events", "nextPageToken"], list_calendars: ["calendars", "nextPageToken"], suggest_time: ["timeSlots", "omittedAttendees"] };
  if (Object.keys(raw).length && !resultFields[operation].some(field => Object.hasOwn(raw, field))) throw new CalendarMcpError("invalid_response");
  if (operation === "suggest_time") {
    const availability = projectFreeTime(raw, args, token, clipped);
    return { ...base, operation, ...availability, truncated: clipped.truncated };
  }
  const pagination = page(raw, token);
  if (operation === "list_calendars") {
    const calendars = rows(raw, "calendars", PAGE_SIZE, clipped).map(item => {
      if (!isRecord(item) || !isCalendarId(item.id)) throw new CalendarMcpError("invalid_response");
      screenCalendarText(item.id, token);
      if (item.timeZone !== undefined && !isCalendarZone(item.timeZone)) throw new CalendarMcpError("invalid_response");
      return { id: item.id, title: checkedText(item.summary, 300, token, clipped), timeZone: item.timeZone as string | undefined };
    });
    return { ...base, operation, calendars, ...pagination, truncated: clipped.truncated };
  }
  if (raw.timeZone !== undefined && !isCalendarZone(raw.timeZone)) throw new CalendarMcpError("invalid_response");
  const events = rows(raw, "events", PAGE_SIZE, clipped).filter(event => !(isRecord(event) && event.status === "cancelled"))
    .map(event => projectCalendarEvent(event, token, clipped, false));
  return { ...base, operation, events, ...pagination, timeZone: raw.timeZone as string | undefined, truncated: clipped.truncated };
}
