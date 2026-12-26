import { createHash } from "node:crypto";
import {
  clientVisibleMessages, createMessageRequestIdResolver, normalizeSessionTitle, toEpochMs, toMessageIdForUi,
} from "../record/projection.js";
import type { SessionMessage, SessionRecord } from "../types.js";

const SNIPPET_LENGTH = 160;
const PAGE_LENGTH = 2_000;
const PAGE_MESSAGES = 5;

export type MessageAnchor = {
  id: string;
  fingerprint: string;
  offset: number;
  direction: "at" | "older" | "newer";
};

type PageMessage = Pick<SessionMessage, "role" | "createdAt"> & { text: string; truncated?: boolean; reference?: string };
type MessagePage = { messages: PageMessage[]; older?: MessageAnchor; newer?: MessageAnchor };

function conversation(record: SessionRecord): SessionMessage[] {
  if (record.messages.some(message => !message || typeof message !== "object")) return [];
  const visible = clientVisibleMessages(record.messages);
  const chat = visible.filter(message => {
    if ((message.kind !== undefined && message.kind !== "terminal") || message.approvalRequest || message.initiative ||
        message.schedule || message.cronJobId || message.triggerType) return false;
    if (typeof message.id !== "string" || !message.id ||
        typeof message.createdAt !== "string" || !message.createdAt || message.createdAt.length > 64 ||
        typeof message.content !== "string" || !message.content.trim()) return false;
    if (message.role === "user") return message.source === undefined || message.source === "user";
    return message.role === "assistant" && (message.source === undefined || message.source === "request");
  });
  // A scheduled reply also has source "request". Even after the original
  // prompt is deleted, only return linked replies to visible user messages.
  const userRequests = new Set(chat.filter(message => message.role === "user").map(message => message.requestId));
  return chat.filter(message => message.role === "user" || !message.requestId || userRequests.has(message.requestId));
}

function fingerprint(record: SessionRecord, message: SessionMessage): string {
  return createHash("sha256").update(JSON.stringify([
    record.id, record.createdAt, message.id, message.createdAt, message.requestId, message.role,
  ])).update(message.content, "utf16le").digest("base64url");
}

function splitsPair(text: string, offset: number): boolean {
  return /[\uD800-\uDBFF]/.test(text.charAt(offset - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(offset));
}

function centered(text: string, center: number, size: number) {
  let start = Math.max(0, Math.min(center - size / 2, text.length - size));
  let end = Math.min(text.length, start + size);
  if (splitsPair(text, start)) start++;
  if (splitsPair(text, end)) end--;
  return { start, end };
}

export function findMatchingMessage(record: SessionRecord, query: string) {
  if (!query.trim() || query.length > SNIPPET_LENGTH) return;
  const literal = new RegExp(query.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"), "iu");
  const messages = conversation(record);
  let match: { message: SessionMessage; offset: number } | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (match && message.role === "assistant") continue;
    const offset = message.content.search(literal);
    if (offset < 0) continue;
    match = { message, offset };
    if (message.role === "user") break;
  }
  if (!match) return;
  const { message, offset } = match;
  const { start, end } = centered(message.content, offset + Math.floor(query.length / 2), SNIPPET_LENGTH);
  const anchor: MessageAnchor = { id: message.id, fingerprint: fingerprint(record, message), offset, direction: "at" };
  return { anchor, role: message.role, createdAt: message.createdAt, snippet: message.content.slice(start, end) };
}

// Continuation offsets delimit the next unread text, exclusive for older and inclusive for newer.
function segment(text: string, offset: number, direction: MessageAnchor["direction"], budget: number) {
  if (direction === "at") return centered(text, offset, budget);
  if (direction === "older") {
    const start = Math.max(0, offset - budget);
    return { start: splitsPair(text, start) ? start + 1 : start, end: offset };
  }
  const end = Math.min(text.length, offset + budget);
  return { start: offset, end: splitsPair(text, end) ? end - 1 : end };
}

function locateMessage(record: SessionRecord, anchor: MessageAnchor) {
  const messages = conversation(record);
  const { id, offset, direction } = anchor;
  const index = messages.findIndex(message => message.id === id);
  const target = messages[index];
  if (!target || messages.some((message, i) => i !== index && message.id === id)) return;
  if (direction !== "at" && direction !== "older" && direction !== "newer") return;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > target.content.length ||
      (direction === "at" && offset === target.content.length) ||
      splitsPair(target.content, offset) || fingerprint(record, target) !== anchor.fingerprint) return;
  return { messages, index, target };
}

/** A page cursor can point at text that has never been returned to the model. */
export function resolveMessageCitation(record: SessionRecord, anchor: MessageAnchor) {
  if (anchor.direction !== "at") return;
  const message = locateMessage(record, anchor)?.target;
  if (!message || !Number.isFinite(Date.parse(message.createdAt))) return;
  const messageId = String(toMessageIdForUi(message.id));
  if (clientVisibleMessages(record.messages).some(other =>
    other !== message && String(toMessageIdForUi(other.id)) === messageId)) return;
  const requestId = createMessageRequestIdResolver(record.requests ?? [])(message);
  const title = typeof record.title === "string" && record.title !== record.id ? normalizeSessionTitle(record.title) : "";
  return {
    sessionId: record.id, messageId, createdAt: toEpochMs(message.createdAt), title: title || "Previous chat",
    ...(typeof requestId === "string" && requestId ? { requestId } : {}),
  };
}

export function readMessagePage(
  record: SessionRecord, anchor: MessageAnchor, issueReference?: (anchor: MessageAnchor) => string,
): MessagePage | undefined {
  const match = locateMessage(record, anchor);
  if (!match) return;
  const { messages, index, target } = match;
  const { offset, direction } = anchor;
  const first = segment(target.content, offset, direction, PAGE_LENGTH);
  if (first.start === first.end) return;
  const ranges = [{ index, ...first }];
  let remaining = PAGE_LENGTH - (first.end - first.start);

  function adjacent(side: "older" | "newer") {
    const older = side === "older";
    const edge = older ? ranges[0] : ranges[ranges.length - 1];
    const boundary = older ? edge.start : edge.end;
    const whole = older ? boundary === 0 : boundary === messages[edge.index].content.length;
    if (!whole) return { index: edge.index, offset: boundary };
    const next = edge.index + (older ? -1 : 1);
    if (messages[next]) return { index: next, offset: older ? messages[next].content.length : 0 };
  }

  function extend(side: "older" | "newer") {
    if (direction !== "at" && direction !== side) return false;
    if (ranges.length >= PAGE_MESSAGES || !remaining) return false;
    const next = adjacent(side);
    if (!next || next.index === index) return false;
    const range = segment(messages[next.index].content, next.offset, side, remaining);
    if (range.start === range.end) return false;
    remaining -= range.end - range.start;
    const entry = { index: next.index, ...range };
    if (side === "older") ranges.unshift(entry);
    else ranges.push(entry);
    return true;
  }

  // Grow around a hit, but never backfill a continuation with already returned text.
  while (remaining && ranges.length < PAGE_MESSAGES) {
    const before = extend("older");
    if (!extend("newer") && !before) break;
  }
  const page: MessagePage = {
    messages: ranges.map(({ index, start, end }) => {
      const message = messages[index];
      const { role, createdAt, content } = message;
      const reference = issueReference?.(message === target && direction === "at" ? anchor : {
        id: message.id, fingerprint: fingerprint(record, message), offset: start, direction: "at",
      });
      return { role, createdAt, text: content.slice(start, end),
        ...(reference ? { reference } : {}),
        ...(start || end < content.length ? { truncated: true } : {}) };
    }),
  };
  for (const side of ["older", "newer"] as const) {
    const next = adjacent(side);
    if (!next) continue;
    const message = messages[next.index];
    page[side] = { id: message.id, fingerprint: fingerprint(record, message), offset: next.offset, direction: side };
  }
  return page;
}
