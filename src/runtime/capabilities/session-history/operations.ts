import { randomBytes } from "node:crypto";
import { LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } from "../../../capabilities/local-name-search.js";
import { findMatchingMessage, readMessagePage, resolveMessageCitation, type MessageAnchor } from "../../../sessions/search/messages.js";
import type { SessionHistorySource } from "../../../sessions/search/source.js";
import type { SessionReferenceTarget } from "../../../shared/session-references.js";
import { readAgentAssociations } from "../../agents/session-association.js";

const MAX_REFERENCES = 256;
const MAX_MATCHES = 8;
const MAX_INSPECTED = 128;

type Pointer = { sessionId: string; anchor: MessageAnchor };
type Owner = { runtimeDir: string; sessionId: string; requestId: string };

function matchTime(createdAt: string): number {
  const time = Date.parse(createdAt);
  return Number.isFinite(time) ? time : Number.MIN_SAFE_INTEGER;
}

function validPointer(value: unknown): value is Pointer {
  if (!value || typeof value !== "object" || !("sessionId" in value) || typeof value.sessionId !== "string" ||
      !("anchor" in value) || !value.anchor || typeof value.anchor !== "object") return false;
  const anchor = value.anchor;
  return "id" in anchor && typeof anchor.id === "string" && "fingerprint" in anchor &&
    typeof anchor.fingerprint === "string" && "offset" in anchor && Number.isSafeInteger(anchor.offset) &&
    "direction" in anchor && (anchor.direction === "at" || anchor.direction === "older" || anchor.direction === "newer");
}

export function sessionOperations(source: SessionHistorySource, owner: Owner, saved?: unknown) {
  const references = new Map<string, Pointer>();
  if (Array.isArray(saved) && saved.length <= MAX_REFERENCES) {
    for (const item of saved) {
      if (Array.isArray(item) && typeof item[0] === "string" && validPointer(item[1])) references.set(item[0], item[1]);
    }
  }

  function issue(sessionId: string, anchor: MessageAnchor) {
    // Overlapping pages can include an existing match. Refresh it within the same bounded map.
    const existing = [...references].find(([, pointer]) => pointer.sessionId === sessionId &&
      pointer.anchor.direction === anchor.direction && pointer.anchor.offset === anchor.offset &&
      pointer.anchor.fingerprint === anchor.fingerprint && pointer.anchor.id === anchor.id);
    const token = existing?.[0] ?? randomBytes(12).toString("base64url");
    if (existing) references.delete(token);
    references.set(token, { sessionId, anchor });
    if (references.size > MAX_REFERENCES) references.delete(references.keys().next().value!);
    return token;
  }

  async function allowedReader() {
    const agents = await readAgentAssociations(owner.runtimeDir);
    if (agents.sessionIds.has(owner.sessionId) || agents.requestIds.has(owner.requestId)) throw new Error("session_unavailable");
    const read = async (id: string, signal?: AbortSignal) => {
      if (id.trim() === owner.sessionId || agents.sessionIds.has(id.trim())) return;
      const record = await source.read(id, signal);
      if (record?.messages.some(message => message.requestId && agents.requestIds.has(message.requestId))) return;
      return record;
    };
    return { read, agents };
  }

  async function search(raw: string, signal?: AbortSignal) {
    const query = raw.trim();
    if (!query || query.length > LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH) return;
    const { ids, incomplete } = await source.candidates(query, signal);
    const { read } = await allowedReader();
    const matches = [];
    let truncated = incomplete || ids.length > MAX_INSPECTED;
    for (const id of ids.slice(0, MAX_INSPECTED)) {
      signal?.throwIfAborted();
      try {
        const record = await read(id, signal);
        const hit = record && findMatchingMessage(record, query);
        if (!hit) continue;
        if (matches.length === MAX_MATCHES) {
          truncated = true;
          break;
        }
        const { anchor, ...excerpt } = hit;
        matches.push({ reference: issue(id, anchor), ...excerpt });
      } catch {
        signal?.throwIfAborted();
        truncated = true;
      }
    }
    signal?.throwIfAborted();
    // Sort only the selected hits. Equal times retain the candidate order.
    matches.sort((a, b) => matchTime(b.createdAt) - matchTime(a.createdAt));
    return { matches, truncated, ...(truncated ? { hint: "Incomplete search. Try a more specific phrase." } : {}) };
  }

  async function page(reference: string, signal?: AbortSignal) {
    const target = references.get(reference);
    if (!target) return;
    const { read } = await allowedReader();
    const record = await read(target.sessionId, signal);
    signal?.throwIfAborted();
    const result = record && readMessagePage(record, target.anchor, anchor => issue(target.sessionId, anchor));
    if (!result) return;
    return {
      ...(result.older ? { older: issue(target.sessionId, result.older) } : {}),
      ...(result.newer ? { newer: issue(target.sessionId, result.newer) } : {}),
      messages: result.messages,
    };
  }

  async function resolveCitation(reference: string, signal?: AbortSignal): Promise<SessionReferenceTarget | undefined> {
    signal?.throwIfAborted();
    const target = references.get(reference);
    if (!target || target.anchor.direction !== "at") return;
    try {
      const { read, agents } = await allowedReader();
      const record = await read(target.sessionId, signal);
      signal?.throwIfAborted();
      const citation = record && resolveMessageCitation(record, target.anchor);
      // The UI can recover a request ID even for legacy replies with no explicit ID.
      if (citation?.requestId && agents.requestIds.has(citation.requestId)) return;
      return citation;
    } catch {
      signal?.throwIfAborted();
      return undefined;
    }
  }

  function hasCitations() {
    for (const { anchor } of references.values()) if (anchor.direction === "at") return true;
    return false;
  }

  return { search, page, resolveCitation, hasCitations, snapshot: () => [...references] };
}
