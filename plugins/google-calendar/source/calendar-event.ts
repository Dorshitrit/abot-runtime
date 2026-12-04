import { CalendarMcpError, checkedText, isCalendarEmail, isCalendarZone, isCivilDate, isEventId, isRecord, screenCalendarText } from "./calendar-fields.js";
import { eventTimestamp } from "./zoned-event-time.js";

export type CalendarEvent = {
  id: string; title: string; start: string; end?: string; allDay: boolean; timeZone?: string;
  status?: "confirmed" | "tentative"; location?: string; description?: string; descriptionOmitted?: boolean;
  organizer?: string; attendees?: string[];
};

export function calendarMoment(raw: unknown) {
  if (!isRecord(raw)) throw new CalendarMcpError("invalid_response");
  if (raw.timeZone !== undefined && !isCalendarZone(raw.timeZone)) throw new CalendarMcpError("invalid_response");
  const timeZone = typeof raw.timeZone === "string" ? raw.timeZone : undefined;
  if (isCivilDate(raw.date) && raw.dateTime === undefined) return { value: raw.date, allDay: true, timeZone };
  if (raw.dateTime !== undefined && raw.date === undefined) return { value: eventTimestamp(raw.dateTime, timeZone), allDay: false, timeZone };
  throw new CalendarMcpError("invalid_response");
}

function emailAddress(raw: unknown, token: string) {
  if (!isRecord(raw) || raw.email === undefined) return undefined;
  if (!isCalendarEmail(raw.email)) throw new CalendarMcpError("invalid_response");
  screenCalendarText(raw.email, token);
  return raw.email;
}

export function projectCalendarEvent(raw: unknown, token: string, clipped: { truncated: boolean }, detail: boolean): CalendarEvent {
  if (!isRecord(raw) || !isEventId(raw.id)) throw new CalendarMcpError("invalid_response");
  screenCalendarText(raw.id, token);
  const start = calendarMoment(raw.start);
  const end = raw.end === undefined ? undefined : calendarMoment(raw.end);
  if (end && (end.allDay !== start.allDay || Date.parse(end.value) < Date.parse(start.value))) throw new CalendarMcpError("invalid_response");
  const event: CalendarEvent = {
    id: raw.id, title: checkedText(raw.summary, 300, token, clipped) ?? "", start: start.value, allDay: start.allDay,
    ...(end ? { end: end.value } : {}), ...(start.timeZone ? { timeZone: start.timeZone } : {}),
  };
  if (raw.status === "confirmed" || raw.status === "tentative") event.status = raw.status;
  if (!detail) return event;
  event.location = checkedText(raw.location, 300, token, clipped);
  const description = checkedText(raw.description, 2_000, token, clipped);
  if (description && /<[a-z/!][^>]*>/iu.test(description)) event.descriptionOmitted = true;
  else if (description) event.description = description;
  event.organizer = emailAddress(raw.organizer, token);
  if (raw.attendees !== undefined) {
    if (!Array.isArray(raw.attendees)) throw new CalendarMcpError("invalid_response");
    if (raw.attendees.length > 20) clipped.truncated = true;
    event.attendees = raw.attendees.slice(0, 20).map(attendee => emailAddress(attendee, token))
      .filter((email): email is string => email !== undefined);
  }
  return event;
}
