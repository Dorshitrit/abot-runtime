import type { ToolRequestState } from "../../../src/plugin-sdk/index.js";
import { GmailMcpError, isRecord } from "./gmail-read-errors.js";

type Clock = { asOf: number; timeZone: string };
export type GmailMorning = Clock & { unreadOnly: boolean };
const clockKey = "gmail.morning-clock.v1";

const dateErrors = {
  invalid_morning_page: "Use the unchanged nextPageToken from the same morning search on this Gmail connection, or start a fresh search.",
  invalid_search_date: "Use search_morning_mail for this morning. For other dates use after:YYYY/MM/DD or before:YYYY/MM/DD. Use newer_than:1d only for a rolling day.",
  invalid_time_zone: "Use an IANA time zone such as Asia/Jerusalem, or omit it to use the Runtime computer's time zone.",
};
export class GmailSearchDateError extends Error {
  constructor(readonly code: keyof typeof dateErrors) { super(dateErrors[code]); }
}

export function validateSearchDates(query: string) {
  // Quoted text can legitimately contain a literal such as "after:today".
  const operators = query.replace(/"(?:\\.|[^"\\])*(?:"|$)/gu, " ");
  if (/(?:^|[\s({])-?(?:after|before):(?:today|yesterday|tomorrow)(?=$|[\s)}])/iu.test(operators)) {
    throw new GmailSearchDateError("invalid_search_date");
  }
}

function isClock(value: unknown): value is Clock {
  return isRecord(value) && typeof value.asOf === "number" && Number.isFinite(new Date(value.asOf).getTime()) &&
    typeof value.timeZone === "string" && value.timeZone.length > 0 && value.timeZone.length <= 100;
}

// Freeze the day for paging and for a request resumed after local midnight.
// Ordinary reads never add a clock to the saved request.
export function prepareMorningClock(state?: ToolRequestState): () => Clock {
  const saved = state?.read(clockKey);
  if (saved !== undefined && !isClock(saved)) throw new GmailMcpError("invalid_input");
  const clock: Clock = saved ?? { asOf: Date.now(), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  let registered = false;
  const useClock = () => {
    if (!registered) state?.register(clockKey, { snapshot: () => clock });
    registered = true;
    return clock;
  };
  if (saved !== undefined) useClock();
  return useClock;
}

function localFormatter(zone: string) {
  if (!zone || zone.length > 100 || /^[+-]/u.test(zone)) throw new GmailSearchDateError("invalid_time_zone");
  try {
    return new Intl.DateTimeFormat("sv-SE-u-ca-iso8601-nu-latn", {
      timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23",
    });
  } catch { throw new GmailSearchDateError("invalid_time_zone"); }
}

export function resolveMorning(params: Record<string, unknown>, clock: Clock): GmailMorning {
  if (params.unreadOnly !== undefined && typeof params.unreadOnly !== "boolean") throw new GmailMcpError("invalid_input");
  const timeZone = params.timeZone === undefined ? clock.timeZone : params.timeZone;
  if (typeof timeZone !== "string") throw new GmailSearchDateError("invalid_time_zone");
  localFormatter(timeZone);
  return { asOf: clock.asOf, timeZone, unreadOnly: params.unreadOnly === true };
}

export function restoreMorning(value: unknown): GmailMorning {
  if (!isClock(value) || !("unreadOnly" in value) || typeof value.unreadOnly !== "boolean") throw new GmailMcpError("invalid_input");
  return resolveMorning({ unreadOnly: value.unreadOnly, timeZone: value.timeZone }, value);
}

function localDay(formatter: Intl.DateTimeFormat, instant: number) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map(({ type, value }) => [type, value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

export function morningDate(morning: GmailMorning) {
  return localDay(localFormatter(morning.timeZone), morning.asOf).date;
}

export function morningQuery(morning: GmailMorning) {
  const day = Date.parse(morningDate(morning) + "T00:00:00Z");
  // MCP calendar dates are not user-zone boundaries. Fetch a covering set
  // with absolute dates so a later approval repeats exactly the same search.
  const dateAt = (offset: number) => new Date(day + offset * 86_400_000).toISOString().slice(0, 10).replaceAll("-", "/");
  return `${morning.unreadOnly ? "is:unread " : ""}after:${dateAt(-1)} before:${dateAt(2)}`;
}

export function morningMessageFilter(morning: GmailMorning) {
  const formatter = localFormatter(morning.timeZone);
  const { date } = localDay(formatter, morning.asOf);
  return (message: unknown) => {
    if (!isRecord(message)) throw new GmailMcpError("invalid_response");
    if (morning.unreadOnly && !(Array.isArray(message.labelIds) && message.labelIds.includes("UNREAD"))) return false;
    const time = typeof message.internalDate === "string" && /^\d{1,15}$/u.test(message.internalDate)
      ? Number(message.internalDate)
      : typeof message.date === "string" && /(?:Z|[+-]\d\d:\d\d)$/iu.test(message.date) ? Date.parse(message.date) : NaN;
    if (!Number.isFinite(time) || time > morning.asOf) return false;
    const local = localDay(formatter, time);
    return local.date === date && local.hour < 12;
  };
}
