import { hasGmailIdentifier, hasGmailPageToken, screenGmailText } from "./gmail-content-screen.js";
import { GmailMcpError, isRecord } from "./gmail-read-errors.js";
import { projectGmailSearchOmissions } from "./gmail-search-omissions.js";

export const SEARCH_PAGE_SIZE = 8;
const MAX_THREAD_MESSAGES = 8;
const MAX_TEXT_PER_READ = 12_000;

type Projection = { remaining: number; truncated: boolean; accessToken: string };
type EvidenceMessage = { id: string; subject?: string; sender?: string; date?: string; snippet?: string; plaintextBody?: string };
type EvidenceThread = { id: string; messages: EvidenceMessage[]; messageCount?: number };

function projectText(value: unknown, maxChars: number, state: Projection): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new GmailMcpError("invalid_response");
  screenGmailText(value, state.accessToken);
  const clean = value.replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "");
  const limit = Math.min(maxChars, state.remaining);
  const projected = clean.slice(0, limit);
  state.remaining -= projected.length;
  if (projected.length < clean.length) state.truncated = true;
  return projected;
}

function messageId(value: unknown, state: Projection): string {
  if (!hasGmailIdentifier(value)) throw new GmailMcpError("invalid_response");
  screenGmailText(value, state.accessToken);
  return value;
}

function projectMessage(raw: unknown, includeBody: boolean, state: Projection): EvidenceMessage {
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  const projected: EvidenceMessage = { id: messageId(raw.id, state) };
  const fields = { subject: 300, sender: 250, date: 48, snippet: 320, plaintextBody: 4_000 };
  for (const field of Object.keys(fields) as Array<keyof typeof fields>) {
    if (field === "plaintextBody" && !includeBody) continue;
    const text = projectText(raw[field], fields[field], state);
    if (text !== undefined) projected[field] = text;
  }
  return projected;
}

function projectThread(raw: unknown, includeBody: boolean, state: Projection): EvidenceThread {
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  const messages = raw.messages ?? [];
  if (!Array.isArray(messages)) throw new GmailMcpError("invalid_response");
  const limit = includeBody ? MAX_THREAD_MESSAGES : 1;
  const thread = {
    id: messageId(raw.id, state),
    messages: messages.slice(0, limit).map((message) => projectMessage(message, includeBody, state)),
  };
  if (messages.length > limit) state.truncated = true;
  if (raw.messageCount === undefined) return thread;
  if (typeof raw.messageCount !== "number" || !Number.isSafeInteger(raw.messageCount) || raw.messageCount < 0) {
    throw new GmailMcpError("invalid_response");
  }
  if (includeBody && raw.messageCount > thread.messages.length) state.truncated = true;
  return { ...thread, messageCount: raw.messageCount };
}

export function projectThreadRead(raw: Record<string, unknown>, requestedId: string, accessToken: string) {
  if (raw.id !== requestedId) throw new GmailMcpError("invalid_response");
  const state = { remaining: MAX_TEXT_PER_READ, truncated: false, accessToken };
  const thread = projectThread(raw, true, state);
  return {
    operation: "get_thread" as const, source: "untrusted_gmail", partial: true,
    coverage: "accessible_messages_excluding_drafts", truncated: state.truncated, thread,
  };
}

export function projectThreadSearch(raw: Record<string, unknown>, accessToken: string) {
  const state = { remaining: MAX_TEXT_PER_READ, truncated: false, accessToken };
  // Google explicitly documents {} as a successful search with no matches.
  const searchFields = ["threads", "nextPageToken", "resultCountEstimate", "omittedContent"];
  if (Object.keys(raw).length && !searchFields.some((field) => Object.hasOwn(raw, field))) {
    throw new GmailMcpError("invalid_response");
  }
  const items = raw.threads ?? [];
  if (!Array.isArray(items)) throw new GmailMcpError("invalid_response");
  const threads = items.slice(0, SEARCH_PAGE_SIZE).map((item) => projectThread(item, false, state));
  const nextPageToken = raw.nextPageToken;
  if (nextPageToken !== undefined && nextPageToken !== "") {
    if (!hasGmailPageToken(nextPageToken)) throw new GmailMcpError("invalid_response");
    screenGmailText(nextPageToken, accessToken);
  }
  return {
    operation: "search_threads" as const, source: "untrusted_gmail", partial: true,
    coverage: "results_accessible_without_google_approval", truncated: state.truncated || items.length > SEARCH_PAGE_SIZE,
    hasMore: Boolean(nextPageToken), ...(nextPageToken ? { nextPageToken: nextPageToken as string } : {}),
    ...projectGmailSearchOmissions(raw.omittedContent), threads,
  };
}
