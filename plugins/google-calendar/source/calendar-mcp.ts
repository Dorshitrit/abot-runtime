import { readGmailResponse, readGmailToolData } from "../../gmail/source/gmail-mcp-response.js";
import { GmailMcpError } from "../../gmail/source/gmail-read-errors.js";
import { CALENDAR_MCP_RESOURCE } from "../account/oauth.cjs";
import { CalendarMcpError, isRecord } from "./calendar-fields.js";
import { calendarArguments, type CalendarOperation } from "./calendar-read-input.js";
import { projectCalendarResult } from "./calendar-result.js";

export { CalendarMcpError };
export type CalendarReadContext = { token: string; signal: AbortSignal; assertCurrent: () => void; fetchImpl: typeof fetch };
const version = "2026-07-28";

function hasInvalidParameters(rpc: Record<string, unknown>, httpStatus: number) {
  const error = rpc.error;
  if (isRecord(error) && rpc.jsonrpc === "2.0" && rpc.id === 1 && error.code === -32602) return true;
  if (httpStatus === 400 && isRecord(error) && error.code === 400 && error.status === "INVALID_ARGUMENT") return true;
  const result = rpc.result;
  if (rpc.jsonrpc !== "2.0" || rpc.id !== 1 || !isRecord(result) || result.isError !== true ||
      result.resultType === "input_required" || result.inputRequests || !isRecord(result._meta)) return false;
  const google = result._meta["google.com/error"];
  return isRecord(google) && google.code === 400 && google.status === "INVALID_ARGUMENT";
}

export async function callCalendarRead(context: CalendarReadContext, operation: CalendarOperation,
  params: Record<string, unknown>) {
  const { token, signal, assertCurrent, fetchImpl } = context;
  if (!token || /[\s\p{Cc}]/u.test(token)) throw new CalendarMcpError("authorization_failed");
  const args = calendarArguments(operation, params, token);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: operation, arguments: args, _meta: {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientInfo": { name: "ABot Google Calendar", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    } },
  });
  if (signal.aborted) throw new CalendarMcpError("cancelled");
  assertCurrent();
  let response: Response | undefined;
  try {
    response = await fetchImpl(CALENDAR_MCP_RESOURCE, {
      method: "POST", credentials: "omit", cache: "no-store", redirect: "error", body, signal,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": version, "Mcp-Method": "tools/call", "Mcp-Name": operation },
    });
    if (response.status === 401) throw new CalendarMcpError("authorization_failed");
    if (response.status === 403) throw new CalendarMcpError("access_denied");
    if (!response.ok && response.status !== 400) throw new CalendarMcpError("request_failed");
    const rpc = await readGmailResponse(response, 1, signal);
    if (hasInvalidParameters(rpc, response.status)) throw new CalendarMcpError("invalid_parameters");
    const data = readGmailToolData(rpc, 1);
    if (!response.ok) throw new CalendarMcpError("request_failed");
    signal.throwIfAborted();
    return projectCalendarResult(operation, args, data, token);
  } catch (error) {
    if (signal.aborted) throw new CalendarMcpError("cancelled");
    if (error instanceof CalendarMcpError) throw error;
    if (error instanceof GmailMcpError) throw new CalendarMcpError(error.code);
    throw new CalendarMcpError("request_failed");
  } finally {
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
  }
}
