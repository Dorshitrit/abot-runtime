import { CalendarMcpError, isCalendarTimestamp, isCalendarZone } from "./calendar-fields.js";

// Google may specify a civil time plus an IANA zone. Resolve at the event's date,
// including DST transitions. Preserve the earlier occurrence in a repeated hour.
export function eventTimestamp(value: unknown, zone: unknown): string {
  if (isCalendarTimestamp(value, true)) return value;
  if (typeof value !== "string" || !isCalendarTimestamp(value, false) || !isCalendarZone(zone)) throw new CalendarMcpError("invalid_response");
  const wall = Date.parse(value + "Z");
  const fmt = new Intl.DateTimeFormat("en", { timeZone: zone, timeZoneName: "longOffset" });
  function offset(instant: number) {
    const name = fmt.formatToParts(instant).find(part => part.type === "timeZoneName")?.value;
    if (name === "GMT") return 0;
    const m = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/u.exec(name ?? "");
    if (!m) throw new CalendarMcpError("invalid_response");
    return (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1000;
  }
  const candidates = [wall - 86_400_000, wall, wall + 86_400_000].map(time => wall - offset(time));
  const matches = candidates.filter(time => time + offset(time) === wall);
  if (!matches.length) throw new CalendarMcpError("invalid_response");
  return new Date(Math.min(...matches)).toISOString();
}
