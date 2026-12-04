import { GmailMcpError, isRecord } from "./gmail-read-errors.js";

const MAX_RESPONSE_BYTES = 512 * 1024;

function parseRecord(text: string): Record<string, unknown> {
  let decoded: unknown;
  try { decoded = JSON.parse(text); } catch { throw new GmailMcpError("invalid_response"); }
  if (!isRecord(decoded)) throw new GmailMcpError("invalid_response");
  return decoded;
}

function readSseEvent(frame: string, requestId: number): Record<string, unknown> | undefined {
  const data = frame.split(/\r\n|\r|\n/u).filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /u, "")).join("\n");
  if (!data) return;
  const rpc = parseRecord(data);
  if (rpc.jsonrpc !== "2.0") throw new GmailMcpError("invalid_response");
  if (rpc.method === "elicitation/create") throw new GmailMcpError("approval_required");
  if (rpc.method && !Object.hasOwn(rpc, "id")) return; // Unused server notification.
  if (rpc.id !== requestId || rpc.method) throw new GmailMcpError("invalid_response");
  return rpc;
}

export async function readGmailResponse(response: Response, requestId: number, signal: AbortSignal) {
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  const isSse = mediaType === "text/event-stream";
  if (mediaType !== "application/json" && !isSse) throw new GmailMcpError("invalid_response");
  if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) throw new GmailMcpError("response_too_large");
  if (!response.body) throw new GmailMcpError("invalid_response");
  const reader = response.body.getReader();
  const cancelReader = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancelReader, { once: true });
  let size = 0;
  let buffer = "";
  const eventBoundary = /(?:\r\n|\n|\r(?!\n)){2}/gu;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      size += value?.byteLength ?? 0;
      if (size > MAX_RESPONSE_BYTES) throw new GmailMcpError("response_too_large");
      const previousLength = buffer.length;
      buffer += decoder.decode(value, { stream: !done });
      if (isSse) {
        let boundary: RegExpExecArray | null;
        eventBoundary.lastIndex = Math.max(0, previousLength - 3);
        while ((boundary = eventBoundary.exec(buffer))) {
          const event = readSseEvent(buffer.slice(0, boundary.index), requestId);
          if (event) return event;
          buffer = buffer.slice(boundary.index + boundary[0].length);
          eventBoundary.lastIndex = 0;
        }
      }
      if (done) break;
    }
    if (!isSse) return parseRecord(buffer);
    // Some providers finish a single JSON-RPC event at EOF.
    const event = readSseEvent(buffer, requestId);
    if (event) return event;
    throw new GmailMcpError("invalid_response");
  } finally {
    signal.removeEventListener("abort", cancelReader);
    cancelReader();
    reader.releaseLock();
  }
}

export function readGmailToolData(rpc: Record<string, unknown>, requestId: number): Record<string, unknown> {
  if (rpc.jsonrpc !== "2.0" || rpc.id !== requestId || rpc.method) throw new GmailMcpError("invalid_response");
  if (Object.hasOwn(rpc, "error")) {
    if (isRecord(rpc.error) && rpc.error.code === -32021) throw new GmailMcpError("approval_required");
    throw new GmailMcpError("request_failed");
  }
  const result = rpc.result;
  if (!isRecord(result)) throw new GmailMcpError("invalid_response");
  if (result.resultType === "input_required" || Object.hasOwn(result, "inputRequests")) {
    throw new GmailMcpError("approval_required");
  }
  if (result.isError) {
    const meta = result._meta;
    const googleError = isRecord(meta) ? meta["google.com/error"] : undefined;
    const details = isRecord(googleError) && Array.isArray(googleError.details) ? googleError.details : [];
    const denied = details.some((detail) => isRecord(detail) && detail.domain === "mcp.googleapis.com" &&
      (detail.reason === "AdminPolicyBlock" || detail.reason === "UserDeniedAction"));
    throw new GmailMcpError(denied ? "access_denied" : "request_failed");
  }
  if (result.resultType !== undefined && result.resultType !== "complete") throw new GmailMcpError("invalid_response");
  if (Object.hasOwn(result, "structuredContent")) {
    if (!isRecord(result.structuredContent)) throw new GmailMcpError("invalid_response");
    return result.structuredContent;
  }
  if (!Array.isArray(result.content) || result.content.length !== 1) throw new GmailMcpError("invalid_response");
  const [block] = result.content;
  if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") throw new GmailMcpError("invalid_response");
  return parseRecord(block.text);
}
