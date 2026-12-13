import type { IncomingMessage, ServerResponse } from "node:http";
import { expect, test, vi } from "vitest";
import type { SessionRecord } from "../../sessions/types.js";
import { assertOrdinaryWebSession } from "../../runtime/agents/session-association.js";
import { WebSessionRoutes } from "./session-routes.js";
import { issueReviewShell } from "./sandbox-review-grants.js";

vi.mock("../../runtime/agents/session-association.js", () => ({ assertOrdinaryWebSession: vi.fn() }));

const scope = { sessionId: "chat", requestId: "turn", generation: "current" };
const query = "environment=dev&requestId=turn&generation=current";
const at = "2026-12-12T12:49:56Z";
function execution(id = "attempt", tool = "exec", result: Record<string, unknown> = {}) {
  return { executionId: id, adapterResult: {
    kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
    result: { tool, ...result },
  } };
}
function recorded(entries = [execution()]): SessionRecord {
  return {
    id: "chat", title: "Demo", createdAt: at, updatedAt: at, messageCount: 1, lastAgentMode: "reasoning",
    messages: [{ id: "terminal", createdAt: at, role: "assistant", source: "request", kind: "terminal",
      content: "private message", requestId: "turn", observationContent: JSON.stringify({
        kind: "runtime_execution_tool_observation_v1", requestId: "turn", results: entries,
      }) }],
    requests: [{ ...scope, status: "completed", createdAt: at, updatedAt: at, lastSeqNo: entries.length,
      events: entries.map(({ executionId, adapterResult }, i) => ({
        type: "event", requestId: "turn", timestamp: at, seqNo: i + 1,
        payload: { ...scope, executionId, name: "tool.completed", tool: adapterResult.result.tool },
      })) }],
  };
}

function browser(headers: Record<string, string>, remoteAddress = "127.0.0.1") {
  return { method: "GET", headers: { host: "localhost:8080", "sec-fetch-site": "same-origin", ...headers },
    rawHeaders: ["Host", "localhost:8080"],
    socket: { remoteAddress, localAddress: "127.0.0.1", localPort: 8080 } } as unknown as IncomingMessage;
}

async function get(session: SessionRecord | null, options: {
  query?: string; headers?: Record<string, string>; remoteAddress?: string; sessionId?: string;
} = {}) {
  const token = issueReviewShell(browser({ "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" }), false)!;
  const request = browser({
    "sec-fetch-mode": "cors", "sec-fetch-dest": "empty", "x-abot-review-shell": token, ...options.headers,
  }, options.remoteAddress);
  const getSessionById = vi.fn(async () => session);
  const services = { config: { paths: { runtimeDir: "/qa" } }, sessions: { getSessionById } };
  const res = { status: 0, body: "", headers: {} as Record<string, string>,
    setHeader(key: string, value: string) { this.headers[key] = value; },
    writeHead(status: number) { this.status = status; }, end(text: string) { this.body = text; } };
  const segments = ["chat", "sessions", options.sessionId ?? "chat", "command-results"];
  const url = new URL("/web-api/" + segments.join("/") + "?" + (options.query ?? query), "http://localhost:8080");
  const handled = await new WebSessionRoutes({} as never).handle({
    method: "GET", request, segments, url, environmentId: "dev", environment: { services } as never,
    response: res as unknown as ServerResponse, body: null,
  });
  expect(handled).toBe(true);
  return { ...res, payload: JSON.parse(res.body), getSessionById };
}

test("keeps file changes and a nonzero exit together, then reports a retry separately", async () => {
  const res = await get(recorded([
    execution("first", "exec", { exitCode: 1, ok: false, stdout: "", stderr: "AssertionError",
      data: { processStatus: "completed", appliedFiles: 4, workspace: { directory: "private" } } }),
    execution("second", "exec", { exitCode: 0, stdout: "done", data: { appliedFiles: 1 } }),
    execution("wait", "exec_wait", { data: { processStatus: "running" } }),
    execution("cancel", "exec_cancel", { data: { processStatus: "cancelled", appliedFiles: 0 } }),
    execution("unrelated", "other", { stdout: "private" }),
  ]));
  expect(res.status).toBe(200);
  expect(res.headers["cache-control"]).toContain("no-store");
  expect(res.payload).toEqual({ ok: true, results: [
    { executionId: "first", tool: "exec", exitCode: 1, appliedFiles: 4, processStatus: "completed",
      stdout: "", stderr: "AssertionError" },
    { executionId: "second", tool: "exec", exitCode: 0, stdout: "done", appliedFiles: 1 },
    { executionId: "wait", tool: "exec_wait", processStatus: "running" },
    { executionId: "cancel", tool: "exec_cancel", processStatus: "cancelled", appliedFiles: 0 },
  ] });
});

test("only a local same-origin UI fetch with an active shell may read output", async () => {
  const denied: Record<string, string>[] = [
    { "x-abot-review-shell": "unknown" }, { "sec-fetch-site": "cross-site" },
    { origin: "https://example.com" }, { "sec-fetch-mode": "navigate" }, { "sec-fetch-dest": "document" },
  ];
  for (const headers of denied) {
    const result = await get(recorded(), { headers });
    expect(result.status).toBe(403);
    expect(result.getSessionById).not.toHaveBeenCalled();
  }
  expect((await get(recorded(), { remoteAddress: "192.0.2.1" })).status).toBe(403);
  vi.mocked(assertOrdinaryWebSession).mockRejectedValueOnce(new Error("agent_session_requires_agents_workspace"));
  expect((await get(recorded())).status).toBe(409);
});

test("rejects missing, ambiguous and cross-scope references", async () => {
  for (const invalid of [
    query + "&requestId=turn", query + "&file=path", "requestId=turn&generation=current",
    "environment=dev&requestId=turn", query.replace("dev", "other"),
  ]) {
    const result = await get(recorded(), { query: invalid });
    expect(result.status).toBe(400);
    expect(result.getSessionById).not.toHaveBeenCalled();
  }
  expect((await get(recorded(), { sessionId: "../other" })).getSessionById).not.toHaveBeenCalled();
  expect((await get(null)).status).toBe(404);
  expect((await get(recorded(), { sessionId: "different" })).status).toBe(404);
  expect((await get(recorded(), { query: query.replace("turn", "previous") })).status).toBe(404);
  expect((await get(recorded(), { query: query.replace("current", "stale") })).status).toBe(404);
  const duplicate = recorded();
  duplicate.requests!.push(duplicate.requests![0]!);
  expect((await get(duplicate)).status).toBe(404);
});

test("suppresses wrong event bindings, ambiguous IDs and untrusted observations", async () => {
  const valid = execution("id", "exec", { stdout: "private" });
  for (const patch of [{ tool: "exec_wait" }, { generation: "old" }, { sessionId: "other" },
    { requestId: "other" }, { name: "tool.started" }, { executionId: "other" }]) {
    const source = recorded([valid]);
    Object.assign(source.requests![0]!.events[0]!.payload, patch);
    expect((await get(source)).payload.results).toEqual([]);
  }
  const duplicateEvent = recorded([valid]);
  duplicateEvent.requests![0]!.events.push(duplicateEvent.requests![0]!.events[0]!);
  const duplicateResult = recorded([valid, valid]);
  duplicateResult.requests![0]!.events.pop();
  const duplicateMessage = recorded([valid]);
  duplicateMessage.messages.push(duplicateMessage.messages[0]!);
  const active = recorded([valid]);
  active.requests![0]!.status = "streaming";
  const unbound = recorded([valid]);
  unbound.messages[0]!.observationContent = unbound.messages[0]!.observationContent!.replace('"turn"', '"other"');
  const wrongAuthority = recorded([{ ...valid, adapterResult: { ...valid.adapterResult, authority: "untrusted" } }]);
  for (const source of [duplicateEvent, duplicateResult, duplicateMessage, active, unbound, wrongAuthority]) {
    expect((await get(source)).payload.results).toEqual([]);
  }
});

test("caps output per stream and serialized reply while retaining observed counts", async () => {
  const long = "a".repeat(1199) + "🟢";
  const result = await get(recorded([
    execution("first", "exec", { stdout: long, stderr: "short", data: { outputBounds: { stderr: { truncated: true } } } }),
    ...Array.from({ length: 40 }, (_, i) => execution(String(i), "exec", {
      stdout: "\u0001".repeat(2000), stderr: "中".repeat(2000), exitCode: i,
    })),
  ]));
  expect(result.payload.results[0]).toMatchObject({
    stdout: "a".repeat(1199), stdoutTruncated: true, stderr: "short", stderrTruncated: true,
  });
  expect(result.payload.results.at(-1)).toMatchObject({ exitCode: 39, executionId: "39" });
  expect(Buffer.byteLength(result.body)).toBeLessThanOrEqual(64 * 1024);
});
