import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import { createAgentDatabase } from "../../agent-database/index.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { createFileSessionStore } from "../adapters/file-session-store.js";
import { coreLocalTextSearch } from "../capabilities/core-tool-contracts.js";
import type { RuntimeModelExecutionPolicy } from "../config/model-execution-policy.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createLocalRuntimeOwner } from "../local-host/app-owner.js";
import type { LocalPendingToolApproval } from "../local-host/request-approval-contracts.js";
import { makeOwnerControlPeer } from "./support/local-runtime-owner-peer.js";
import { handleRunRequest } from "../request/handler.js";
import { createMemoryRecallHarness } from "./support/memory-recall-runner.js";
import {
  capsules, decision, filesystemScopeFixture, messages, type FilesystemModelInput, type FilesystemScriptCall,
} from "./support/filesystem-scope-integration-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const query = "קפה";
const priorTitle = "בחירת קפה ☕";
const previous = "אני מעדיף קפה הפוך";
const reply = "Thanks for telling me.";
const discover = (query: string): FilesystemScriptCall => ({
  step: "execution.decision", output: decision({ action: "search_tools", query }),
});
const search: FilesystemScriptCall = {
  step: "execution.decision", output: decision({
    action: "invoke_capability", capabilityId: "search_sessions", workingDirectory: ".", selectionControls: { query },
  }),
};
const stop: FilesystemScriptCall = {
  step: "execution.decision", output: decision({ action: "blocked", response: "Which source?" }),
};

async function run(steps: FilesystemScriptCall[], options: {
  supervisor?: boolean; deny?: string; ask?: boolean; tables?: boolean; recallLimit?: number;
} = {}) {
  const policy = options.supervisor ? "supervisor-worker-v1" : "execution-agent-v1";
  const f = await filesystemScopeFixture(policy, 32_000, ["local-search.local_search"]);
  onTestFinished(f.close);
  const store = createFileSessionStore({ sessionsDir: f.config.paths.sessionsDir });
  await store.getOrCreateSession("active");
  await store.updateSessionTitle("active", "Current chat");
  await store.appendMessage("earlier", "user", previous, { requestId: "previous" });
  await store.appendMessage("earlier", "assistant", reply, { requestId: "previous" });
  await store.updateSessionTitle("earlier", priorTitle);
  await store.appendRequestEvent("earlier", "previous", { type: "completed", output: "private-event קפה" });
  await writeFile(join(f.config.paths.agentWorkDir, query + ".md"), "private-file-content");
  if (options.tables) {
    const database = createAgentDatabase({
      runtimeDirectory: f.config.paths.runtimeDir, environmentId: f.config.runtimeId, withLock: withFileLock,
    });
    await database.change({
      kind: "create", requestId: "seed", name: query, columns: [{ name: "Item", type: "text" }],
      rows: [{ Item: "private-cell" }],
    });
    await database.changeAccess({ enabled: true, expectedRevision: 0 });
  }
  const scripted: RuntimeModelExecutionPolicy = {
    policy, ...(options.deny ? { plugins: { deny: [options.deny] } } : {}),
  };
  const approval = vi.fn(async () => ({ approved: false }));
  const script = f.script(steps);
  const memory = options.recallLimit ? createMemoryRecallHarness({
    policy, decide: () => undefined, retrieve: async () => ({ available: true, records: [] }),
  }).memory : undefined;
  await handleRunRequest({ send: (data: string) => f.events.push(JSON.parse(data)) } as unknown as WebSocket, {
    type: "run_request", requestId: "history-1", sessionId: "active", input: "Where did we mention קפה?",
    agentMode: "reasoning", toolPermissionMode: options.ask ? "ask" : "full_plus",
    modelPreference: { profileId: "scripted", scope: "all" },
  }, {
    runtimeConfig: { ...f.config, modelExecutionPolicies: { scripted },
      ...(memory ? { longTermMemory: { enabled: true, emitClientEvents: false, maxRecallCallsPerRequest: options.recallLimit } } : {}),
    },
    sessionStore: store, toolRegistry: f.registry, longTermMemory: memory,
    modelGatewayClient: script.model, toolApprovalController: { requestToolApproval: approval },
  });
  script.assertComplete();
  return { calls: script.invoke.mock.calls.map(([input]) => input), events: f.events, store, approval };
}

function result(input: FilesystemModelInput, id: string) {
  const record = capsules(input, "runtime_execution_capability_result_v1").map(item => item.result as {
    capabilityId: string; outcome: string; adapterResult: { result: { content: string } };
  }).find(item => item.capabilityId === id);
  expect(record?.outcome).toBe("succeeded");
  return JSON.parse(record!.adapterResult.result.content);
}

const recallHint = "recall_memory searches saved facts only.";
const matchHint = "use read_session with the match reference before answering.";
const hintCounts = (calls: FilesystemModelInput[], hint: string) =>
  calls.map(input => messages(input).filter(message => message.role === "system" && message.content.includes(hint)).length);

it("accepts follow-up guidance only from the registered search with a usable reference", () => {
  expect(coreLocalTextSearch("other", "search_sessions")).toBeUndefined();
  expect(coreLocalTextSearch("session_history", "read_session")).toBeUndefined();
  const search = coreLocalTextSearch("session_history", "search_sessions")!;
  const incomplete = [null, "reference", {}, { reference: " " }, { reference: 1 }, { reference: "x".repeat(65) }];
  expect(search.matchGuidance!(incomplete)).toBeUndefined();
  expect(search.matchGuidance!([...incomplete, { reference: "opaque" }])).toContain(matchHint);
});

it.each([1, 2])("distinguishes saved facts from discoverable chat history while recall is offered (limit %i)", async recallLimit => {
  const { calls } = await run([
    { step: "execution.decision", output: decision({ action: "recall_memory", query }) },
    discover("search_sessions"), search, stop,
  ], { recallLimit, deny: "local-search.local_search" });
  expect(JSON.stringify(calls[0]!.format)).not.toContain("search_local_data");
  const afterRecall = recallLimit === 1 ? 0 : 1;
  expect(hintCounts(calls, recallHint)).toEqual([1, afterRecall, afterRecall, afterRecall]);
  expect(JSON.stringify(calls[0]!.messages)).toContain("An empty memory lookup tells you nothing about chat history.");
  expect(hintCounts(calls, matchHint)).toEqual([0, 0, 0, 1]);
  expect(result(calls[3]!, "search_sessions").matches).toHaveLength(1);
});

it("discovers a prior message on demand and opens its conversation window using the returned reference", async () => {
  const { calls, store } = await run([
    discover("search_sessions"), search, discover("read_session"),
    { step: "execution.decision", output: input => {
      const { matches } = result(input, "search_sessions");
      expect(matches).toMatchObject([{ role: "user", snippet: expect.stringContaining(previous), reference: expect.any(String) }]);
      return decision({ action: "invoke_capability", capabilityId: "read_session", selectionControls: { reference: matches[0].reference } });
    } },
    { step: "execution.decision", output: decision({ action: "respond" }) },
    { step: "execution.response", output: "Found a conversation." },
  ]);
  expect(hintCounts(calls, recallHint)).toEqual([0, 0, 0, 0, 0, 0]);
  expect(hintCounts(calls, matchHint)).toEqual([0, 0, 1, 0, 0, 0]);
  expect(JSON.stringify(calls.slice(0, 2).map(call => call.messages))).not.toContain(previous);
  expect(JSON.stringify(calls[3]!.messages)).not.toContain(reply);
  expect(result(calls[4]!, "read_session").messages).toMatchObject([
    { role: "user", text: previous }, { role: "assistant", text: reply },
  ]);
  expect(JSON.stringify(calls.map(call => call.messages))).not.toContain("private-event");
  expect(JSON.stringify((await store.getSessionSnapshot("active"))?.messages)).not.toContain(previous);
});

const missHint = "No matches across the searched sources.";

it("renders only the selected joint match in place, with identical live and persisted targets", async () => {
  const prefix = "📌 כתבת בשיחה ";
  const { calls, events, store } = await run([
    { step: "execution.decision", output: decision({ action: "search_local_data", workingDirectory: ".", query }) },
    { step: "execution.decision", output: decision({ action: "respond" }) },
    { step: "execution.response", output: input => {
      const { matches } = result(input, "search_sessions");
      return prefix + "[שיחה קודמת](chat:" + matches[0].reference + ") על קפה. [עוד שיחה](chat:invented)";
    } },
  ], { tables: true });
  expect(hintCounts(calls, "](chat:REFERENCE)")).toEqual([0, 0, 1]);
  expect(JSON.stringify(calls.map(call => call.messages))).not.toContain(priorTitle);
  const source = (await store.getSessionSnapshot("earlier"))!.messages[0]!;
  const text = prefix + priorTitle + " על קפה. עוד שיחה";
  const sessionReferences = [{
    sessionId: "earlier", messageId: String(source.id), requestId: "previous", createdAt: source.createdAt,
    start: prefix.length, end: prefix.length + priorTitle.length,
  }];
  expect(events.find(event => event.type === "completed")).toMatchObject({ output: text, sessionReferences });
  expect((await store.getSessionSnapshot("active"))!.messages.at(-1)).toMatchObject({ text, sessionReferences });
  expect(JSON.stringify((await store.getSessionById("active"))!.messages)).not.toContain("](chat:");
});

it("offers no citation syntax after an empty search", async () => {
  const { calls, store } = await run([
    discover("search_sessions"),
    { step: "execution.decision", output: decision({
      action: "invoke_capability", capabilityId: "search_sessions", workingDirectory: ".", selectionControls: { query: "absent" },
    }) },
    { step: "execution.decision", output: decision({ action: "respond" }) },
    { step: "execution.response", output: "No match." },
  ]);
  expect(hintCounts(calls, "](chat:REFERENCE)")).toEqual([0, 0, 0, 0]);
  expect((await store.getSessionSnapshot("active"))!.messages.at(-1)).not.toHaveProperty("sessionReferences");
});

it("gives one hint on the next decision after a complete joint miss, without replacing any receipts", async () => {
  const { calls } = await run([
    { step: "execution.decision", output: decision({ action: "search_local_data", workingDirectory: ".", query: "absent" }) },
    discover("search_sessions"), stop,
  ], { tables: true });
  const guidance = calls.map(input => messages(input).filter(m => m.role === "system" && m.content.includes(missHint)));
  expect(guidance.map(group => group.length)).toEqual([0, 1, 0]);
  expect(guidance[1][0].content).toContain("Name-only searches do not cover item contents.");
  for (const id of ["search_sessions", "search_file_names", "search_table_names"]) {
    expect(result(calls[1]!, id)).toMatchObject({ matches: [], truncated: false });
  }
  const initial = JSON.stringify(calls[0]!.messages);
  expect(initial).toContain("Use it only when the source is unclear");
  expect(initial).toContain("use search_tools to find its own tool and search only there");
  expect(initial).toContain("Use one short distinctive keyword");
});

it("does not turn a standalone session miss into a joint miss", async () => {
  const { calls } = await run([
    discover("search_sessions"),
    { step: "execution.decision", output: decision({
      action: "invoke_capability", capabilityId: "search_sessions", workingDirectory: ".", selectionControls: { query: "absent" },
    }) }, stop,
  ], { tables: true });
  expect(result(calls[2]!, "search_sessions")).toMatchObject({ matches: [], truncated: false });
  expect(hintCounts(calls, matchHint)).toEqual([0, 0, 0]);
  expect(JSON.stringify(calls[2]!.messages)).not.toContain(missHint);
});

it("evaluates each joint lookup independently, including a hit after a miss", async () => {
  const { calls } = await run([
    { step: "execution.decision", output: decision({ action: "search_local_data", workingDirectory: ".", query: "absent" }) },
    { step: "execution.decision", output: decision({ action: "search_local_data", query: "מעדיף" }) },
    stop,
  ], { tables: true });
  expect(JSON.stringify(calls[1]!.messages)).toContain(missHint);
  expect(JSON.stringify(calls[2]!.messages)).toContain(previous);
  expect(hintCounts(calls, matchHint)).toEqual([0, 0, 1]);
  expect(JSON.stringify(calls[2]!.messages)).not.toContain(missHint);
});

it("includes session matches alongside file names in one EA lookup even with Tables off", async () => {
  const { calls } = await run([
    { step: "execution.decision", output: decision({ action: "search_local_data", workingDirectory: ".", query }) }, stop,
  ]);
  expect(JSON.stringify(calls[0]!.format)).toContain("search_local_data");
  expect(result(calls[1]!, "search_sessions").matches).toMatchObject([{ snippet: expect.stringContaining(previous) }]);
  expect(result(calls[1]!, "search_file_names").matches).toEqual([query + ".md"]);
  expect(JSON.stringify(calls[1]!.messages)).not.toMatch(/private-event|private-file-content/);
});

it("exposes no previous messages after an Ask refusal", async () => {
  const { approval, events, calls } = await run([discover("search_sessions"), search, stop], { ask: true });
  expect(approval).toHaveBeenCalledOnce();
  expect(events.some(event => event.name === "tool.approval.rejected")).toBe(true);
  expect(JSON.stringify(calls.map(call => call.messages))).not.toContain(previous);
});

it("omits denied session access from discovery and the shared action", async () => {
  const { calls } = await run([discover("older conversations"), stop], { deny: "session_history", recallLimit: 2 });
  expect(JSON.stringify(calls[0]!.format)).toContain("recall_memory");
  expect(JSON.stringify(calls.map(call => [call.messages, call.format]))).not.toMatch(/search_sessions|read_session|search_local_data/);
});

it("keeps cross-session tools out of SUPER even when a worker receives the read group", async () => {
  const { calls } = await run([
    { step: "supervisor.decision", output: decision({
      action: "invoke_role", roleId: "worker", objective: "Find a conversation.", workerCapabilityScope: { catalogGroupIds: ["read"] },
    }) },
    { step: "worker.decision", output: input => workerFusedReply(input, { action: "return_result" }, "Done.").text },
    { step: "worker.result", output: "No records inspected." },
    { step: "supervisor.decision", output: decision({ action: "respond" }) },
    { step: "supervisor.decision", output: decision({ action: "respond" }) },
    { step: "supervisor.response", output: "Done." },
  ], { supervisor: true });
  expect(calls.filter(call => call.modelStep === "supervisor.decision")).toHaveLength(4);
  expect(JSON.stringify(calls.find(call => call.modelStep === "worker.decision")!.format)).toContain("search_local_files");
  expect(JSON.stringify(calls.map(call => [call.messages, call.format]))).not.toMatch(/search_sessions|read_session|search_local_data/);
});

it("returns three independent results, with excerpts only from chats, and can follow a joint reference", async () => {
  const { calls } = await run([
    { step: "execution.decision", output: decision({ action: "search_local_data", workingDirectory: ".", query }) },
    discover("read_session"),
    { step: "execution.decision", output: input => {
      const { matches } = result(input, "search_sessions");
      return decision({ action: "invoke_capability", capabilityId: "read_session",
        selectionControls: { reference: matches[0].reference } });
    } }, stop,
  ], { tables: true, recallLimit: 2 });
  expect(hintCounts(calls, recallHint)).toEqual([1, 1, 1, 1]);
  expect(hintCounts(calls, matchHint)).toEqual([0, 1, 0, 0]);
  expect(result(calls[1]!, "search_sessions").matches).toMatchObject([{ snippet: previous }]);
  expect(result(calls[1]!, "search_table_names").matches).toEqual([query]);
  expect(result(calls[1]!, "search_file_names").matches).toEqual([query + ".md"]);
  expect(result(calls[3]!, "read_session").messages).toHaveLength(2);
  expect(JSON.stringify(calls.map(call => call.messages))).not.toMatch(/private-cell|private-event|private-file-content/);
});

it("requires separate approvals for chat and file lookup in Ask", async () => {
  const { approval, calls } = await run([
    { step: "execution.decision", output: decision({ action: "search_local_data", workingDirectory: ".", query }) }, stop,
  ], { ask: true, tables: true });
  expect(approval).toHaveBeenCalledTimes(2);
  expect(hintCounts(calls, matchHint)).toEqual([0, 0]);
  expect(result(calls[1]!, "search_table_names").matches).toEqual([query]);
  expect(JSON.stringify(calls[1]!.messages)).not.toContain(previous);
});

it("resumes a real saved Ask twice, checking the original match before exposing its context", async () => {
  const f = await filesystemScopeFixture("execution-agent-v1", 32_000, ["local-search.local_search"]);
  const store = createFileSessionStore({ sessionsDir: f.config.paths.sessionsDir });
  await store.getOrCreateSession("active");
  await store.updateSessionTitle("active", "Established chat");
  await store.appendMessage("other", "user", previous, { requestId: "prior" });
  await store.appendMessage("other", "assistant", reply, { requestId: "prior" });
  await store.updateSessionTitle("other", priorTitle);
  const script = f.script([
    discover("search_sessions"), search, { step: "execution.decision", output: input => {
      const { matches } = result(input, "search_sessions");
      return decision({ action: "invoke_capability", capabilityId: "read_session",
        selectionControls: { reference: matches[0].reference } });
    } },
    { step: "execution.decision", output: decision({ action: "respond" }) },
    { step: "execution.response", output: input => {
      const { messages } = result(input, "read_session");
      return "See [the reply](chat:" + messages[1].reference + ").";
    } },
  ]);
  const owner = await createLocalRuntimeOwner(f.config, { models: script.model, tools: f.registry });
  const { peer } = makeOwnerControlPeer("session-history");
  const ids = { sessionId: "active", requestId: "ask-lookup" };
  try {
    await owner.call("request.run", [{
      type: "run_request", ...ids, text: "Look for an earlier conversation.", toolPermissionMode: "ask",
      agentMode: "reasoning", modelPreference: { profileId: "scripted", scope: "all" },
    }, { durableApprovals: true, approvalAvailable: true }], peer);
    for (const stage of ["search", "read"]) {
      const [approval] = await owner.call("request.approvals", [ids.sessionId], peer) as LocalPendingToolApproval[];
      expect(approval?.wait, stage).toBeDefined();
      expect(JSON.stringify(script.invoke.mock.calls.map(([call]) => call.messages))).not.toContain(reply);
      const accepted = await owner.call("request.approval.decide", [{
        ...ids, approvalId: approval.request.approvalId, ...approval.wait, commandId: stage, approved: true,
      }], peer);
      expect(accepted).toMatchObject({ accepted: true });
      await owner.whenIdle?.();
    }
    script.assertComplete();
    expect(result(script.invoke.mock.calls.at(-1)![0], "read_session").messages).toHaveLength(2);
    const reloaded = createFileSessionStore({ sessionsDir: f.config.paths.sessionsDir });
    const answer = (await reloaded.getSessionSnapshot("active"))!.messages.at(-1)!;
    expect(answer.text).toBe("See " + priorTitle + ".");
    expect(answer.sessionReferences).toMatchObject([{
      start: 4, end: 4 + priorTitle.length, sessionId: "other", messageId: "2", requestId: "prior",
    }]);
  } finally {
    await owner.stop();
    await f.close();
  }
}, 20_000);
