import type { IncomingMessage, ServerResponse } from "node:http";
import { readExecutionToolObservation } from "../../sessions/memory/execution-observation.js";
import { assertValidSessionId } from "../../sessions/record/rules.js";
import type { SessionRecord, SessionRequestRecord } from "../../sessions/types.js";
import type { JsonObject, RuntimeEnvironment } from "./contracts.js";
import { hasSameOrigin } from "./config-mutation-request.js";
import { sendJson } from "./http.js";
import { hasReviewHostAuthority, hasReviewShell } from "./sandbox-review-grants.js";

function isCommandResultsFetch(req?: IncomingMessage): boolean {
  if (!req || !hasReviewHostAuthority(req, false) || !hasSameOrigin(req)) return false;
  if (req.headers["sec-fetch-site"] !== "same-origin" || req.headers["sec-fetch-dest"] !== "empty") return false;
  if (!["same-origin", "cors"].includes(String(req.headers["sec-fetch-mode"]))) return false;
  const shell = req.headers["x-abot-review-shell"];
  return typeof shell === "string" && hasReviewShell(req, shell);
}

function record(value: unknown): JsonObject | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  return value as JsonObject;
}

function indexExecutions(entries: readonly unknown[]) {
  const unique = new Map<string, JsonObject | undefined>();
  for (const entry of entries) {
    const item = record(entry), id = item?.executionId;
    if (typeof id !== "string" || !id || id.length > 256) continue;
    unique.set(id, unique.has(id) ? undefined : item);
  }
  return unique;
}

function* observedCommands(session: SessionRecord, request: SessionRequestRecord) {
  if (request.status !== "completed" && request.status !== "failed") return;
  const messages = session.messages.filter(message => message.role === "assistant" && message.source === "request" &&
    message.kind === "terminal" && message.requestId === request.requestId);
  if (messages.length !== 1) return;
  const observation = readExecutionToolObservation(messages[0]!);
  if (!observation) return;
  const results = indexExecutions(observation.results);
  const completions = request.events.filter(event => event.type === "event" && event.requestId === request.requestId &&
    event.payload.name === "tool.completed" && event.payload.requestId === request.requestId &&
    event.payload.sessionId === session.id && event.payload.generation === request.generation);
  for (const [executionId, event] of indexExecutions(completions.map(event => event.payload))) {
    const tool = event?.tool;
    if (tool !== "exec" && tool !== "exec_wait" && tool !== "exec_cancel") continue;
    const adapter = record(results.get(executionId)?.adapterResult);
    if (adapter?.kind !== "registered_tool_execution_result_v1" ||
        adapter.authority !== "registered_plugin" || adapter.status !== "executed") continue;
    const result = record(adapter.result);
    if (result?.tool !== tool) continue;
    const data = record(result.data), row: JsonObject = { executionId, tool };
    if (Number.isSafeInteger(result.exitCode)) row.exitCode = result.exitCode;
    if (typeof data?.appliedFiles === "number" && Number.isSafeInteger(data.appliedFiles) && data.appliedFiles >= 0)
      row.appliedFiles = data.appliedFiles;
    if (typeof data?.processStatus === "string" && /^[a-z_]{1,48}$/u.test(data.processStatus))
      row.processStatus = data.processStatus;
    yield { row, result, bounds: record(data?.outputBounds) };
  }
}

/** Reserve space for the recorded facts first. Excerpts use only the remaining JSON budget. */
function commandRows(session: SessionRecord, request: SessionRequestRecord) {
  let remaining = 64 * 1024 - Buffer.byteLength(JSON.stringify({ ok: true, results: [] }));
  const rows: JsonObject[] = [];
  const streams = ["stdout", "stderr"] as const;
  const excerpts: { row: JsonObject; stream: typeof streams[number]; text: string; truncated: boolean }[] = [];
  for (const { row, result, bounds } of observedCommands(session, request)) {
    for (const stream of streams) {
      const text = result[stream], truncated = record(bounds?.[stream])?.truncated === true;
      if (truncated || typeof text === "string") row[stream + "Truncated"] = true;
      if (typeof text === "string") excerpts.push({ row, stream, text, truncated });
    }
    const cost = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (cost > remaining) break;
    remaining -= cost;
    rows.push(row);
  }
  for (const { row, stream, text, truncated } of excerpts) {
    if (remaining <= 0) break;
    const preview = text.slice(0, 1200).replace(/[\uD800-\uDBFF]$/u, "");
    const cost = Buffer.byteLength(JSON.stringify({ [stream]: preview }));
    if (cost > remaining) continue;
    remaining -= cost;
    row[stream] = preview;
    if (!truncated && preview.length === text.length) delete row[stream + "Truncated"];
  }
  return rows;
}

export async function sendCommandResults(req: IncomingMessage | undefined, res: ServerResponse, url: URL | undefined,
  environmentId: string, environment: RuntimeEnvironment, sessionId: string) {
  res.setHeader("cache-control", "private, no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("cross-origin-resource-policy", "same-origin");
  if (!isCommandResultsFetch(req)) return sendJson(res, 403, { ok: false, error: "local_request_required" });
  const params = url?.searchParams;
  const requestId = params?.get("requestId"), generation = params?.get("generation");
  const invalid = () => sendJson(res, 400, { ok: false, error: "invalid_command_scope" });
  if (!requestId || !generation || params?.size !== 3 || params.get("environment") !== environmentId) return invalid();
  try { assertValidSessionId(sessionId); } catch { return invalid(); }
  const session = await environment.services.sessions.getSessionById(sessionId);
  const matches = session?.requests?.filter(request => request.requestId === requestId);
  const request = matches?.length === 1 ? matches[0] : undefined;
  if (!session || session.id !== sessionId || !request || request.sessionId !== sessionId || request.generation !== generation)
    return sendJson(res, 404, { ok: false, error: "command_results_unavailable" });
  sendJson(res, 200, { ok: true, results: commandRows(session, request) });
}
