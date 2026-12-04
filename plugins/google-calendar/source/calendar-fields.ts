import { screenGmailText, hasGmailPageToken } from "../../gmail/source/gmail-content-screen.js";
import { isRecord, type GmailMcpError } from "../../gmail/source/gmail-read-errors.js";

export { isRecord, hasGmailPageToken };
const messages = {
  invalid_input: "The Calendar read request is invalid.",
  invalid_parameters: "Google rejected the Calendar request parameters.",
  invalid_response: "Google returned an unsupported Calendar response.",
  request_failed: "The Calendar read request failed.",
  approval_required: "Google requires interactive approval for this Calendar read.",
  access_denied: "Google denied access to this Calendar data.",
  response_too_large: "The Calendar response exceeded the local size limit.",
  authorization_failed: "The Calendar authorization is no longer valid.",
  cancelled: "The Calendar read was cancelled.",
  content_blocked: "The local Calendar content screen withheld this data.",
} satisfies Record<GmailMcpError["code"] | "invalid_parameters", string>;

export class CalendarMcpError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]); this.name = "CalendarMcpError"; }
}

export function screenCalendarText(text: string, token: string) {
  try { screenGmailText(text, token); }
  catch { throw new CalendarMcpError("content_blocked"); }
}

export function isCalendarEmail(value: unknown): value is string {
  return typeof value === "string" && value.length <= 254 && /^[^\s@\p{C}<>:\/\\]+@[A-Za-z0-9.-]+$/u.test(value);
}

export function isCalendarId(value: unknown): value is string {
  return value === "primary" || isCalendarEmail(value);
}

export function isEventId(value: unknown): value is string {
  return typeof value === "string" && /^[\w-]{1,1024}$/u.test(value);
}

export function isCalendarZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 96 || !/^[\w+-]+(?:\/[\w+-]+)*$/u.test(value)) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}

export function isCivilDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const parsed = new Date(value + "T00:00:00Z");
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function isCalendarTimestamp(value: unknown, requireOffset: boolean): value is string {
  if (typeof value !== "string" || !isCivilDate(value.slice(0, 10))) return false;
  const time = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/u.exec(value);
  return Boolean(time && (!requireOffset || time[1]) && Number.isFinite(Date.parse(time[1] ? value : value + "Z")));
}

export function checkedText(value: unknown, limit: number, token: string, clipped: {truncated: boolean}) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new CalendarMcpError("invalid_response");
  screenCalendarText(value, token);
  const clean = value.replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "");
  if (clean.length > limit) clipped.truncated = true;
  return clean.slice(0, limit);
}
