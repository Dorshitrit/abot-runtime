/** A source selected in a reply. Its title is the plain text at [start, end) in UTF-16 units. */
export type SessionReferenceTarget = Readonly<{
  sessionId: string;
  messageId: string;
  createdAt: number;
  requestId?: string;
  title: string;
}>;

export type SessionReference = Omit<SessionReferenceTarget, "title"> & Readonly<{
  start: number;
  end: number;
}>;

export const MAX_SESSION_REFERENCES = 8;

function identifier(value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && !!value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

/** Project only well-formed targets and ordered, non-overlapping spans from persisted metadata. */
export function sessionReferenceFields(
  output: unknown, value: unknown,
): { sessionReferences?: readonly SessionReference[] } {
  if (typeof output !== "string" || !Array.isArray(value) || !value.length || value.length > MAX_SESSION_REFERENCES)
    return {};
  const sessionReferences: SessionReference[] = [];
  let previousEnd = 0;
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return {};
    const { sessionId, messageId, requestId, createdAt, start, end } = entry;
    if (!identifier(sessionId) || sessionId.startsWith(".") || sessionId.includes("..") || /[\\/:]/u.test(sessionId) ||
        !identifier(messageId) || (requestId !== undefined && !identifier(requestId)) ||
        !Number.isSafeInteger(createdAt) || createdAt < 0 ||
        !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < previousEnd ||
        end <= start || end > output.length || !output.slice(start, end).trim()) return {};
    sessionReferences.push({ start, end, sessionId, messageId, createdAt, ...(requestId ? { requestId } : {}) });
    previousEnd = end;
  }
  return { sessionReferences };
}
