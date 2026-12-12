import { createHmac, timingSafeEqual } from "node:crypto";
import { hasGmailPageToken } from "./gmail-content-screen.js";
import { isRecord } from "./gmail-read-errors.js";
import { GmailSearchDateError, restoreMorning, type GmailMorning } from "./morning-search.js";

// Google owns the inner page token. The outer token binds the local filter
// to that page and connection without storing search results between turns.
export function morningPages(identity: string, connectionSecret: string) {
  function sign(payload: string) {
    return createHmac("sha256", connectionSecret).update("abot.gmail.morning-page.v1\0")
      .update(identity).update("\0").update(payload).digest("base64url");
  }

  function encode(morning: GmailMorning, pageToken: string) {
    const payload = Buffer.from(JSON.stringify({ morning, pageToken })).toString("base64url");
    return `gm1:${payload}.${sign(payload)}`;
  }

  function decode(cursor: string, controls: Record<string, unknown>) {
    const invalid = () => new GmailSearchDateError("invalid_morning_page");
    if (cursor.length > 3072) throw invalid();
    const match = /^gm1:([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/u.exec(cursor);
    if (!match) throw invalid();
    const [, payload, signature] = match;
    if (!timingSafeEqual(Buffer.from(signature!), Buffer.from(sign(payload!)))) throw invalid();
    const value: unknown = JSON.parse(Buffer.from(payload!, "base64url").toString("utf8"));
    if (!isRecord(value) || !hasGmailPageToken(value.pageToken)) throw invalid();
    const morning = restoreMorning(value.morning);
    if (controls.timeZone !== undefined && controls.timeZone !== morning.timeZone) throw invalid();
    if (controls.unreadOnly !== undefined && controls.unreadOnly !== morning.unreadOnly) throw invalid();
    return { morning, pageToken: value.pageToken };
  }

  return { encode, decode };
}
