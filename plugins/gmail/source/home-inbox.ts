import { hasGmailIdentifier, hasGmailPageToken, screenGmailText } from "./gmail-content-screen.js";
import { GmailMcpError, isRecord } from "./gmail-read-errors.js";
import { GmailHomeError } from "./home-error.js";
import { requestGmailRead } from "./gmail-mcp.js";
import type { GmailReadInput } from "./gmail-mcp.js";
import { collectHomeSearchOmissions, type HomeOmissionState } from "./gmail-search-omissions.js";

type RecordValue = Record<string, unknown>;
type ReadContext = {
  token: string; signal: AbortSignal; assertCurrent: () => void; fetchImpl: typeof fetch;
  step?: (operation: GmailReadInput["operation"], args: RecordValue, progress?: HomeInboxProgress) => Promise<RecordValue>;
};
const MAX_SEARCH_PAGES = 4;
const THREADS_PER_PAGE = 8;
export const HOME_INBOX_LIMIT = 40;

function field(value: unknown, limit: number, token: string) {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new GmailMcpError("invalid_response");
  screenGmailText(value, token);
  return value.replace(/[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu, "").slice(0, limit);
}

function messageHeader(threadId: string, raw: RecordValue, token: string) {
  if (!hasGmailIdentifier(raw.id) || (raw.threadId !== undefined && raw.threadId !== threadId))
    throw new GmailMcpError("invalid_response");
  screenGmailText(raw.id, token);
  screenGmailText(threadId, token);
  return {
    threadId, id: raw.id, unread: Array.isArray(raw.labelIds) && raw.labelIds.includes("UNREAD"),
    subject: field(raw.subject, 300, token),
    sender: field(raw.sender, 250, token), date: field(raw.date, 64, token),
  };
}

function inboxMessage(raw: unknown): raw is RecordValue {
  if (!isRecord(raw)) throw new GmailMcpError("invalid_response");
  return Array.isArray(raw.labelIds) && raw.labelIds.includes("INBOX");
}

function messageTime(raw: RecordValue, date: string | undefined) {
  if (typeof raw.internalDate === "string" && /^\d{1,15}$/u.test(raw.internalDate)) return Number(raw.internalDate);
  return Date.parse(date ?? "") || 0;
}

type TimedHeader = { header: ReturnType<typeof messageHeader>; time: number };
export type HomeInboxProgress = {
  query: string; page: number; pageToken?: string; nextPageToken?: string;
  visited: string[]; seen: string[]; expand: string[]; latest: TimedHeader[]; truncated?: boolean; omissions?: HomeOmissionState;
};

function request(context: ReadContext, operation: GmailReadInput["operation"], args: RecordValue, progress?: HomeInboxProgress) {
  if (context.step) return context.step(operation, args, progress);
  return requestGmailRead(operation, args, context.token, context.signal, context.fetchImpl, context.assertCurrent);
}

async function threadMessages(context: ReadContext, threadId: string, messageFormat: "MINIMAL" | "PLAIN_TEXT", progress?: HomeInboxProgress) {
  const result = await request(context, "get_thread", { threadId, messageFormat }, progress);
  if (result.id !== threadId || !Array.isArray(result.messages)) throw new GmailMcpError("invalid_response");
  return result.messages as unknown[];
}

function addHeaders(state: HomeInboxProgress, threadId: string, messages: unknown[], token: string) {
  const candidates = new Map(state.latest.map(entry => [entry.header.id, entry]));
  for (const msg of messages.filter(inboxMessage)) {
    const header = messageHeader(threadId, msg, token);
    candidates.set(header.id, { header, time: messageTime(msg, header.date) });
  }
  if (candidates.size > HOME_INBOX_LIMIT) state.truncated = true;
  state.latest = [...candidates.values()].sort((a, b) => b.time - a.time || state.seen.indexOf(a.header.threadId) - state.seen.indexOf(b.header.threadId)).slice(0, HOME_INBOX_LIMIT);
}

function takeSearchPage(context: ReadContext, state: HomeInboxProgress, data: RecordValue) {
  if (Object.keys(data).length && !["threads", "nextPageToken", "resultCountEstimate", "omittedContent"].some(key => Object.hasOwn(data, key)))
    throw new GmailMcpError("invalid_response");
  const reports = collectHomeSearchOmissions(state.omissions);
  reports.addPage(state.query, data.omittedContent);
  state.omissions = reports.snapshot();
  const threads = data.threads ?? [];
  if (!Array.isArray(threads) || threads.length > THREADS_PER_PAGE) throw new GmailMcpError("invalid_response");
  for (const thread of threads) {
    if (!isRecord(thread) || !hasGmailIdentifier(thread.id)) throw new GmailMcpError("invalid_response");
    if (state.seen.includes(thread.id)) continue;
    state.seen.push(thread.id);
    screenGmailText(thread.id, context.token);
    const previews = thread.messages ?? [];
    if (!Array.isArray(previews)) throw new GmailMcpError("invalid_response");
    const complete = typeof thread.messageCount === "number" ? previews.length >= thread.messageCount : previews.length < 5;
    if (complete) addHeaders(state, thread.id, previews, context.token);
    else state.expand.push(thread.id);
  }
  if (data.nextPageToken && !hasGmailPageToken(data.nextPageToken)) throw new GmailMcpError("invalid_response");
  state.nextPageToken = data.nextPageToken as string | undefined;
}

function advancePage(context: ReadContext, state: HomeInboxProgress) {
  if (!state.nextPageToken || state.page >= MAX_SEARCH_PAGES) return false;
  const cutoff = state.latest[HOME_INBOX_LIMIT - 1]?.time;
  if (state.query === "in:inbox" && cutoff && cutoff > 86_400_000) {
    const from = new Date(cutoff - 86_400_000).toISOString().slice(0, 10).replaceAll("-", "/");
    state.truncated = true;
    state.query = "in:inbox after:" + from;
    state.pageToken = undefined;
    state.visited = [];
    return true;
  }
  if (state.visited.includes(state.nextPageToken)) throw new GmailMcpError("invalid_response");
  screenGmailText(state.nextPageToken, context.token);
  state.pageToken = state.nextPageToken;
  state.visited.push(state.pageToken);
  return true;
}

// Only the bounded, already-screened projection and pagination controls survive a challenge.
// The suspended call is always the next call produced by this cursor.
export async function readHomeInbox(context: ReadContext, saved?: HomeInboxProgress) {
  const state: HomeInboxProgress = saved ?? { query: "in:inbox", page: 0, visited: [], seen: [], expand: [], latest: [] };
  let continuingThread = state.expand.length > 0;
  do {
    if (!continuingThread) {
      const data = await request(context, "search_threads", {
        query: state.query, pageSize: THREADS_PER_PAGE, view: "THREAD_VIEW_MINIMAL",
        ...(state.pageToken ? { pageToken: state.pageToken } : {}),
      }, state);
      state.page++;
      takeSearchPage(context, state, data);
    }
    while (state.expand.length) {
      const id = state.expand[0];
      const messages = await threadMessages(context, id, "MINIMAL", state);
      addHeaders(state, id, messages, context.token);
      state.expand.shift();
    }
    continuingThread = false;
  } while (advancePage(context, state));
  const omissions = collectHomeSearchOmissions(state.omissions).summary();
  return { messages: state.latest.map(entry => entry.header), partial: true,
    ...(state.truncated || state.nextPageToken ? { truncated: true } : {}), ...(omissions ? { omissions } : {}) };
}

export async function readHomeMessage(context: ReadContext, threadId: string, messageId: string) {
  if (!hasGmailIdentifier(threadId) || !hasGmailIdentifier(messageId)) throw new GmailMcpError("invalid_input");
  screenGmailText(threadId, context.token);
  screenGmailText(messageId, context.token);
  const messages = await threadMessages(context, threadId, "PLAIN_TEXT");
  const selected = messages.find((msg) => isRecord(msg) && msg.id === messageId);
  if (!isRecord(selected) || !inboxMessage(selected)) throw new GmailHomeError(404, "This inbox message is no longer available.");
  const header = messageHeader(threadId, selected, context.token);
  const body = field(selected.plaintextBody ?? selected.snippet, 12_000, context.token);
  const truncated = typeof selected.plaintextBody === "string" ? selected.plaintextBody.length > 12_000 : Boolean(selected.snippet);
  return { ...header, body, truncated };
}
