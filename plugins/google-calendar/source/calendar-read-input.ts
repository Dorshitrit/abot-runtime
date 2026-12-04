import { CalendarMcpError, hasGmailPageToken, isCalendarEmail, isCalendarId, isCalendarTimestamp, isCalendarZone, isEventId, isRecord, screenCalendarText } from "./calendar-fields.js";

export const operations = ["list_calendars", "list_events", "get_event", "search_events", "suggest_time"] as const;
export type CalendarOperation = typeof operations[number];
export const calendarEventTypes = ["DEFAULT", "OUT_OF_OFFICE", "FOCUS_TIME", "FROM_GMAIL", "BIRTHDAY", "WORKING_LOCATION"];
export const PAGE_SIZE = 12;

const fields: Record<CalendarOperation, string[]> = {
  list_calendars: ["pageToken"],
  list_events: ["calendarId", "startTime", "endTime", "timeZone", "pageToken"],
  get_event: ["calendarId", "eventId"],
  search_events: ["query", "pageToken"],
  suggest_time: ["attendeeEmails", "startTime", "endTime", "timeZone", "durationMinutes"],
};

function invalid(): never { throw new CalendarMcpError("invalid_input"); }

export function resolveCalendarOperation(name: string) {
  return operations.find(operation => "calendar_" + operation === name);
}

function validateRange(params: Record<string, unknown>, required: boolean) {
  const { startTime, endTime, timeZone } = params;
  if (timeZone !== undefined && !isCalendarZone(timeZone)) invalid();
  if ((required || startTime !== undefined) && !isCalendarTimestamp(startTime, false)) invalid();
  if ((required || endTime !== undefined) && !isCalendarTimestamp(endTime, false)) invalid();
  if (typeof startTime === "string" && typeof endTime === "string") {
    const hasOffset = (v: string) => /(?:Z|[+-]\d\d:\d\d)$/u.test(v);
    // Mixed local and absolute bounds need the provider's time-zone rules.
    if (hasOffset(startTime) === hasOffset(endTime)) {
      const suffix = hasOffset(startTime) ? "" : "Z";
      if (Date.parse(startTime + suffix) >= Date.parse(endTime + suffix)) invalid();
    }
  }
}

export function calendarArguments(operation: CalendarOperation, raw: unknown, token?: string): Record<string, unknown> {
  if (!operations.includes(operation) || !isRecord(raw)) return invalid();
  if (Object.keys(raw).some(key => !fields[operation].includes(key))) return invalid();
  for (const value of Object.values(raw)) if (token && typeof value === "string") screenCalendarText(value, token);
  if (raw.pageToken !== undefined && !hasGmailPageToken(raw.pageToken)) return invalid();
  if (raw.calendarId !== undefined && !isCalendarId(raw.calendarId)) return invalid();
  if (operation === "get_event") {
    if (!isEventId(raw.eventId)) return invalid();
    return { ...raw };
  }
  if (operation === "suggest_time") {
    validateRange(raw, true);
    const attendees = raw.attendeeEmails;
    if (!Array.isArray(attendees) || !attendees.length || attendees.length > 20) return invalid();
    for (const attendee of attendees) {
      if (!isCalendarEmail(attendee)) return invalid();
      if (token) screenCalendarText(attendee, token);
    }
    const duration = raw.durationMinutes;
    if (duration !== undefined && (typeof duration !== "number" || !Number.isInteger(duration) || duration < 1 || duration > 1440)) return invalid();
    return { ...raw, preferences: { pageSize: 5 } };
  }
  if (operation === "list_events") {
    validateRange(raw, false);
    return { ...raw, pageSize: PAGE_SIZE, orderBy: "startTime", eventType: calendarEventTypes };
  }
  if (operation === "search_events" && (typeof raw.query !== "string" || !raw.query.trim() ||
      raw.query.length > 512 || /[\p{Cc}\p{Cf}]/u.test(raw.query))) return invalid();
  return { ...raw, pageSize: PAGE_SIZE };
}
