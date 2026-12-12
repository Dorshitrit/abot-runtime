import { GMAIL_MCP_RESOURCE } from "../account/oauth.cjs";
import { hasGmailIdentifier, hasGmailPageToken, screenGmailText } from "./gmail-content-screen.js";
import { type GmailDecision, GmailDecisionError, GmailInputRequired, parseGmailChallenge } from "./gmail-elicitation.js";
import { projectThreadRead, projectThreadSearch, SEARCH_PAGE_SIZE } from "./gmail-mail-evidence.js";
import { readGmailResponse, readGmailToolData } from "./gmail-mcp-response.js";
import { GmailMcpError, isRecord } from "./gmail-read-errors.js";
import { morningQuery, validateSearchDates, type GmailMorning } from "./morning-search.js";

export { GmailMcpError };
export type GmailReadInput = { operation: "search_threads" | "get_thread"; query?: string; threadId?: string; pageToken?: string; morning?: GmailMorning };

const PROTOCOL_VERSION = "2026-07-28";

function assertAccessToken(accessToken: string) {
  if (!accessToken || /[\s\p{Cc}]/u.test(accessToken)) throw new GmailMcpError("authorization_failed");
}

export function gmailReadArguments(input: GmailReadInput, accessToken?: string) {
  if (!isRecord(input)) throw new GmailMcpError("invalid_input");
  if (input.operation === "get_thread") {
    if (Object.keys(input).some((key) => !["operation", "threadId"].includes(key)) || !hasGmailIdentifier(input.threadId)) {
      throw new GmailMcpError("invalid_input");
    }
    if (accessToken) screenGmailText(input.threadId, accessToken);
    return { threadId: input.threadId, messageFormat: "PLAIN_TEXT" };
  }
  if (input.operation !== "search_threads") throw new GmailMcpError("invalid_input");
  if (Object.keys(input).some((key) => !["operation", "query", "pageToken", "morning"].includes(key))) throw new GmailMcpError("invalid_input");
  if (input.morning && input.query !== undefined) throw new GmailMcpError("invalid_input");
  const query = input.morning ? morningQuery(input.morning) : input.query;
  if (typeof query !== "string" || !query.trim() || query.length > 512 || /[\p{Cc}\p{Cf}]/u.test(query)) {
    throw new GmailMcpError("invalid_input");
  }
  validateSearchDates(query);
  if (accessToken) screenGmailText(query, accessToken);
  if (input.pageToken !== undefined) {
    if (!hasGmailPageToken(input.pageToken)) throw new GmailMcpError("invalid_input");
    if (accessToken) screenGmailText(input.pageToken, accessToken);
  }
  return { query, ...(input.pageToken ? { pageToken: input.pageToken } : {}), pageSize: SEARCH_PAGE_SIZE,
    view: input.morning ? "THREAD_VIEW_MINIMAL" : "THREAD_VIEW_SUMMARY" };
}

export async function callGmailRead(
  input: GmailReadInput,
  accessToken: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  assertCurrent?: () => void,
  decision?: GmailDecision,
) {
  assertAccessToken(accessToken);
  const args = gmailReadArguments(input, accessToken);
  const data = await requestGmailRead(input.operation, args, accessToken, signal, fetchImpl, assertCurrent, decision);
  if (input.operation === "get_thread" && args.threadId) return projectThreadRead(data, args.threadId, accessToken);
  return projectThreadSearch(data, accessToken, input.morning);
}

export async function requestGmailRead(
  operation: GmailReadInput["operation"],
  args: Record<string, unknown>,
  accessToken: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
  assertCurrent?: () => void,
  decision?: GmailDecision,
) {
  assertAccessToken(accessToken);
  const requestId = (decision?.round ?? 0) + 1;
  const body = JSON.stringify({
    jsonrpc: "2.0", id: requestId, method: "tools/call",
    params: {
      name: operation, arguments: args,
      ...(decision ? {
        requestState: decision.requestState,
        inputResponses: { approval_choice: decision.choiceId === null ? { action: "cancel" } :
          { action: "accept", content: { approval_choice: decision.choiceId } } },
      } : {}),
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientInfo": { name: "ABot Gmail", version: "1.0.0" },
        "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
      },
    },
  });
  const timedSignal = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  // Google's fixed stateless tools do not require a session or discovery round trip.
  if (signal.aborted) throw new GmailMcpError("cancelled");
  assertCurrent?.();
  let response: Response | undefined;
  let providerRejected = false;
  try {
    response = await fetchImpl(GMAIL_MCP_RESOURCE, {
      method: "POST", redirect: "error", credentials: "omit", cache: "no-store",
      headers: {
        Authorization: "Bearer " + accessToken, "Content-Type": "application/json",
        Accept: "application/json, text/event-stream", "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "tools/call", "Mcp-Name": operation,
      },
      body, signal: timedSignal,
    });
    if (response.status === 401) throw new GmailMcpError("authorization_failed");
    if (response.status === 403) throw new GmailMcpError("access_denied");
    if (!response.ok && response.status !== 400) throw new GmailMcpError("request_failed");
    const rpc = await readGmailResponse(response, requestId, timedSignal);
    const correlated = rpc.id === requestId && rpc.jsonrpc === "2.0" && !Object.hasOwn(rpc, "method");
    if (!correlated) throw new GmailMcpError("invalid_response");
    if (response.ok && !Object.hasOwn(rpc, "error") && isRecord(rpc.result) && rpc.result.resultType === "input_required") {
      throw new GmailInputRequired(parseGmailChallenge(rpc.result, accessToken, operation));
    }
    providerRejected = (
      (isRecord(rpc.error) && Number.isInteger(rpc.error.code) && !Object.hasOwn(rpc, "result")) ||
      (isRecord(rpc.result) && rpc.result.isError === true && !Object.hasOwn(rpc, "error"))
    );
    if (decision && providerRejected && isRecord(rpc.error) && rpc.error.code === -32602)
      throw new GmailDecisionError("decision_unavailable");
    const data = readGmailToolData(rpc, requestId);
    if (!response.ok) throw new GmailMcpError("request_failed");
    if (signal.aborted) throw new GmailMcpError("cancelled");
    if (decision && (decision.choiceId === null || decision.choiceId === "DENY_ONCE")) throw new GmailMcpError("access_denied");
    return data;
  } catch (error) {
    if (decision && (decision.choiceId === null || decision.choiceId === "DENY_ONCE"))
      throw new GmailMcpError("access_denied");
    if (error instanceof GmailDecisionError) throw error;
    if (decision && !providerRejected && !(error instanceof GmailInputRequired) &&
        !(error instanceof GmailMcpError && ["authorization_failed", "access_denied"].includes(error.code)))
      throw new GmailDecisionError("decision_outcome_unknown");
    if (signal.aborted) throw new GmailMcpError("cancelled");
    if (error instanceof GmailMcpError) throw error;
    throw new GmailMcpError("request_failed");
  } finally {
    if (response?.body && !response.body.locked) void response.body.cancel().catch(() => undefined);
  }
}
