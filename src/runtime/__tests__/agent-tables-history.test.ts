import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createAgentDatabase } from "../../agent-database/index.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { buildSessionMemoryCompactionMessages } from "../context/session-memory/compaction/input.js";
import { createRequestSessionMemory } from "../context/session-memory/controller.js";
import { createExecutionHistoryReferenceMemory } from "../context/session-memory/execution-reference-memory.js";
import { captureRequestSessionMemory, restoreRequestSessionMemory } from "../context/session-memory/snapshot.js";
import { projectHistoricalExecutionResult } from "../context/session-memory/visible-execution-history.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { capsules, decision, filesystemScopeFixture, type FilesystemModelInput } from "./support/filesystem-scope-integration-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

function action(capabilityId: string, operation: string, args: unknown) {
  return decision({ action: "invoke_capability", capabilityId,
    selectionControls: { operation, argumentsJson: JSON.stringify(args) },
    ...(operation === "read" ? { workingDirectory: "." } : {}) });
}

function latestPage(input: FilesystemModelInput) {
  const result = capsules(input, "runtime_execution_capability_result_v1").at(-1)?.result as {
    adapterResult: { result: { content: string } };
  };
  return JSON.parse(result.adapterResult.result.content);
}

test("EA keeps active row and trash handles but omits them from the next turn and its restored history", async () => {
  const f = await filesystemScopeFixture("execution-agent-v1");
  try {
    const db = createAgentDatabase({ runtimeDirectory: f.config.paths.runtimeDir,
      environmentId: f.config.runtimeId, withLock: withFileLock });
    const table = "Lists";
    const values = { row: "row data", item: "item data" };
    const revised = { row: "changed data" };
    await db.change({ kind: "create", requestId: "initial", name: table,
      columns: Object.keys(values).map(name => ({ name, type: "text" })), rows: [values, { row: "trash data" }] });
    await db.changeAccess({ enabled: true, expectedRevision: 0 });
    const handles: string[] = [];
    const script = f.script([
      { step: "execution.decision", output: decision({ action: "search_tools", query: "tables" }) },
      { step: "execution.decision", output: action("read_tables", "read", { table }) },
      { step: "execution.decision", output: input => {
        const [first, second] = latestPage(input).rows;
        expect(first.values).toEqual(values);
        handles.push(first.row, second.row);
        return action("manage_tables", "rows", { table, update: [{ row: first.row, values: revised }], delete: [second.row] });
      } },
      { step: "execution.decision", output: action("read_tables", "trash", {}) },
      { step: "execution.decision", output: input => {
        const [{ item }] = latestPage(input).items;
        handles.push(item);
        return action("manage_tables", "restore", { item });
      } },
      { step: "execution.decision", output: decision({ action: "respond" }) },
      { step: "execution.response", output: "Done." },
    ]);
    await f.run(script.model);
    script.assertComplete();
    expect(f.events.filter(event => event.name === "tool.completed")).toMatchObject(
      ["read", "rows", "trash", "restore"].map(operation => ({ ok: true, meta: { operation } })));
    const session = await f.sessions.getOrCreateSession("filesystem-session");
    const options = { scope: "execution_agent" as const, sessionId: session.id, repository: f.sessions,
      compactor: { compact: vi.fn(async () => "unused") } };
    const memory = createRequestSessionMemory({ ...options, session });
    const snapshot = captureRequestSessionMemory(memory);
    const before = JSON.stringify(snapshot);
    expect(handles).toHaveLength(3);
    for (const handle of handles) expect(session.messages.at(-1)!.observationContent).toContain(handle);
    const compaction = buildSessionMemoryCompactionMessages(undefined, { turns: snapshot.source.turns, scope: options.scope });
    for (const current of [memory, restoreRequestSessionMemory(JSON.parse(before), options)]) {
      const history = current.project().historyMessages.at(-1)!.content;
      const controls = createExecutionHistoryReferenceMemory({ requestId: "new", prompt: "Check", sessionMemory: current },
        { modelStep: "capability.controls", callId: "current" })!;
      for (const view of [history, JSON.stringify(controls.project().priorConversationMessages), JSON.stringify(compaction)]) {
        for (const handle of handles) expect(view).not.toContain(handle);
        for (const value of [...Object.values(values), revised.row]) expect(view).toContain(value);
      }
      const [read, , trash] = JSON.parse(history).toolObservation.results;
      expect(JSON.parse(read.adapterResult.result.content).rows[0]).toEqual({ values });
      expect(JSON.parse(trash.adapterResult.result.content).items[0]).toMatchObject({ kind: "row", table });
      expect(JSON.stringify(captureRequestSessionMemory(current))).toBe(before);
    }
  } finally {
    await f.close();
  }
});

test("compacted table receipts shed request-local targets while preserving their summaries", () => {
  const page = { table: "Lists", columns: ["row"], start: 64 };
  const target = (value: unknown) => ({ kind: "tool_target", target: JSON.stringify(value) });
  const row = { representation: "compacted", capabilityId: "read_tables", summary: "The second page.",
    references: [target({ ...page, row: "r12345678" })] };
  expect(projectHistoricalExecutionResult(row)).toEqual({ ...row, references: [target(page)] });
});

test("rejected table attempts keep their failure and omit both copies of the expired edit target", () => {
  const values = { row: "data" };
  const targets = (patch: unknown) => [{ kind: "tool_target", target: JSON.stringify({ table: "Lists", update: [patch] }) }];
  const references = targets({ row: "r12345678", values });
  const adapterResult = { kind: "runtime_capability_rejection_v1", authority: "runtime", status: "rejected",
    stage: "before_external_execution", code: "rejected", message: "Not executed.", references };
  const row = { representation: "original", capabilityId: "manage_tables", adapterResult, references };
  const expected = targets({ values });
  expect(projectHistoricalExecutionResult(row)).toEqual({
    ...row, references: expected, adapterResult: { ...adapterResult, references: expected },
  });
});

test("a lookalike payload on another tool or a legacy record retains its data", () => {
  const result = { ok: true, tool: "other", producedNewInformation: true,
    content: JSON.stringify({ rows: [{ row: "keep me" }] }) };
  const adapterResult = { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed", result };
  const row = { representation: "original", capabilityId: "read_tables", adapterResult };
  for (const other of [row, { ...row, representation: "legacy" },
    { ...row, capabilityId: "other", adapterResult: { ...adapterResult, result: { ...result, tool: "agent_tables" } } },
    { ...row, adapterResult: { ...adapterResult, result: { ...result, tool: "agent_tables", content: "{invalid" } } },
  ]) expect(projectHistoricalExecutionResult(other)).toEqual(other);
});
