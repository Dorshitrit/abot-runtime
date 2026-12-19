import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type WebSocket from "ws";
import { createAgentDatabase } from "../../agent-database/index.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { handleRunRequest } from "../request/handler.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { capsules, decision, filesystemScopeFixture, type FilesystemScriptCall } from "./support/filesystem-scope-integration-fixture.js";

const kind = "personal_tables_v1";
const first = { name: "Travel", description: "Hidden description", columns: [{ name: "PrivateColumn", type: "text" }],
  rows: [{ PrivateColumn: "HiddenCell" }] };
const second = { name: "Ideas", columns: [{ name: "Note", type: "text" }], rows: [{ Note: "Keep this" }] };
const search = { action: "search_tools", query: "tables" };
const call = (capabilityId: string, operation: string, args: unknown) => ({
  action: "invoke_capability", capabilityId,
  selectionControls: { operation, argumentsJson: JSON.stringify(args) },
});

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

async function scenario(enabled: boolean, steps: FilesystemScriptCall[], stable = false, capacity = 32_000, source = first,
  expectedRevision = 1) {
  const f = await filesystemScopeFixture("execution-agent-v1", capacity, ["filesystem.write_file"]);
  try {
    const database = createAgentDatabase({ runtimeDirectory: f.config.paths.runtimeDir,
      environmentId: f.config.runtimeId, withLock: withFileLock });
    const original = await database.change({ kind: "create", requestId: "initial", ...source });
    if (enabled) await database.changeAccess({ enabled: true, expectedRevision: 0 });
    const approval = vi.fn(async () => ({ approved: false }));
    const script = f.script([...steps, { step: "execution.response", output: "Done." }]);
    await handleRunRequest({
      send: (data: string) => f.events.push(JSON.parse(data)),
    } as unknown as WebSocket, {
      type: "run_request", requestId: "table-request", sessionId: "filesystem-session",
      input: "Save an idea and check my tables.", agentMode: "reasoning", toolPermissionMode: "ask",
      modelPreference: { profileId: "scripted", scope: "all" },
    }, {
      runtimeConfig: stable ? { ...f.config, models: {
        ...f.config.models!, providers: { openai: { type: "openai" } }, profiles: { scripted: {
          ...f.config.models!.profiles!.scripted!, provider: "openai", options: { prompt_cache_options: { mode: "implicit" } },
        } },
      } } : f.config, sessionStore: f.sessions, toolRegistry: f.registry,
      modelGatewayClient: script.model, toolApprovalController: { requestToolApproval: approval },
    });
    script.assertComplete();
    expect(approval).not.toHaveBeenCalled();
    const catalog = await database.query({ kind: "catalog" });
    if (!("tables" in catalog)) throw new Error("Expected catalog");
    expect(catalog.tables.find(table => table.id === original.tableId)?.revision).toBe(expectedRevision);
    return { tables: catalog.tables, events: f.events };
  } finally {
    await f.close();
  }
}

it.each([false, true])("EA discovers table names only on request and can create and read in Ask (stable = %s)", async stable => {
  const { tables, events } = await scenario(true, [
    { step: "execution.decision", output: input => {
      expect(capsules(input, kind)).toHaveLength(1);
      expect(capsules(input, kind)[0]).not.toHaveProperty("names");
      expect(capsules(input, kind)[0]).not.toHaveProperty("updateGuidance");
      expect(capsules(input, "runtime_execution_decision_contract_v1").length > 0).toBe(stable);
      expect(JSON.stringify([input.messages, input.format])).not.toMatch(/Travel|HiddenCell|Hidden description|PrivateColumn/);
      expect(JSON.stringify(input.messages)).not.toContain("argumentsJson");
      return decision(search);
    } },
    { step: "execution.decision", output: input => {
      const matches = capsules(input, "runtime_tool_search_results_v1").at(-1)?.matches;
      expect(matches).toEqual(expect.arrayContaining([
        expect.objectContaining({ capabilityId: "read_tables", effect: "observation" }),
        expect.objectContaining({ capabilityId: "manage_tables", effect: "mixed" }),
      ]));
      const contract = JSON.stringify([input.messages, input.format]);
      const guidance = capsules(input, kind)[0]?.updateGuidance;
      expect(guidance).toEqual(expect.stringMatching(/\S/));
      expect(contract.split(String(guidance))).toHaveLength(2);
      expect(contract).not.toContain(first.name);
      expect(contract).toContain("argumentsJson");
      expect(contract).toContain("Create directly.");
      expect(contract).toContain("Read before editing existing data.");
      expect(contract).toContain("Request 1–10 rows (default 10). To continue, set offset to nextOffset.");
      return decision({ ...call("manage_tables", "create", second), workingDirectory: "." });
    } },
    { step: "execution.decision", output: input => {
      expect(capsules(input, kind)[0]).not.toHaveProperty("names");
      expect(JSON.stringify([input.messages, input.format])).not.toMatch(/Travel|HiddenCell/);
      // Both table operations remain available after the write.
      expect(capsules(input, kind)).toHaveLength(1);
      expect(JSON.stringify(input.messages).split("Create directly.")).toHaveLength(2);
      return decision(call("read_tables", "catalog", {}));
    } },
    { step: "execution.decision", output: input => {
      const result = capsules(input, "runtime_execution_capability_result_v1").at(-1)?.result as {
        adapterResult: { result: { content: string } };
      };
      expect(JSON.parse(result.adapterResult.result.content).tables).toEqual(expect.arrayContaining([
        expect.objectContaining({ table: first.name }), expect.objectContaining({ table: second.name }),
      ]));
      expect(capsules(input, kind)[0]).not.toHaveProperty("names");
      expect(JSON.stringify(input.messages)).not.toContain("HiddenCell");
      return decision(call("read_tables", "read", { table: first.name }));
    } },
    { step: "execution.decision", output: input => {
      expect(JSON.stringify(input.messages)).toContain("HiddenCell");
      return decision({ action: "respond" });
    } },
  ], stable);
  expect(tables).toHaveLength(2);
  expect(tables).toContainEqual(expect.objectContaining({ name: second.name, rowCount: 1, updatedBy: "agent" }));
  expect(JSON.stringify(events)).toContain("agent_tables");
  const receipts = events.filter(event => event.name === "tool.completed" && event.tool === "agent_tables");
  expect(receipts).toMatchObject([
    { meta: { operation: "create", tableName: "Ideas", mutationEvidence: true } },
    { meta: { operation: "catalog", mutationEvidence: false } },
    { meta: { operation: "read", tableName: "Travel", tableRowsReturned: 1 } },
  ]);
  expect(JSON.stringify(receipts.map(event => event.meta))).not.toMatch(/HiddenCell|PrivateColumn|Keep this|argumentsJson/);
});

it.each([false, true])("EA appends from targeted discovery without reading rows or calling controls (stable = %s)", async stable => {
  const { tables, events } = await scenario(true, [
    { step: "execution.decision", output: input => {
      expect(JSON.stringify(input.format)).toContain('"target"');
      expect(JSON.stringify([input.messages, input.format])).not.toMatch(/Travel|HiddenCell|PrivateColumn|Hidden description/);
      return decision({ action: "search_tools", query: "manage_tables", target: first.name });
    } },
    { step: "execution.decision", output: input => {
      expect(capsules(input, kind)[0]?.insertSchema).toEqual({ table: first.name, columns: first.columns });
      expect(capsules(input, kind)[0]?.updateGuidance).toEqual(expect.any(String));
      expect(capsules(input, kind)[0]).not.toHaveProperty("names");
      expect(JSON.stringify(input.messages)).not.toMatch(/HiddenCell|Hidden description/);
      expect(capsules(input, "runtime_tool_search_results_v1")[0]?.matches).toMatchObject([
        { capabilityId: "manage_tables" }, { capabilityId: "read_tables" },
      ]);
      return decision({ ...call("manage_tables", "rows", {
        table: first.name, insert: [{ PrivateColumn: "Added" }],
      }), workingDirectory: "." });
    } },
    { step: "execution.decision", output: input => {
      expect(capsules(input, kind)[0]).not.toHaveProperty("insertSchema");
      return decision({ action: "respond" });
    } },
  ], stable, 32_000, first, 2);
  expect(tables).toMatchObject([{ name: first.name, rowCount: 2, updatedBy: "agent" }]);
  expect(events.filter(event => event.name === "tool.completed")).toMatchObject([
    { tool: "agent_tables", ok: true, meta: { operation: "rows", tableRowAction: "insert" } },
  ]);
});

it("EA can read after a management search without exposing a structure for an unspecified target", async () => {
  const { events } = await scenario(true, [
    { step: "execution.decision", output: decision({ action: "search_tools", query: "manage_tables", target: null }) },
    { step: "execution.decision", output: input => {
      expect(capsules(input, kind)[0]).not.toHaveProperty("insertSchema");
      expect(JSON.stringify([input.messages, input.format])).not.toMatch(/Travel|PrivateColumn|HiddenCell/);
      return decision({ ...call("read_tables", "read", { table: first.name }), workingDirectory: "." });
    } },
    { step: "execution.decision", output: input => {
      expect(JSON.stringify(input.messages)).toContain("HiddenCell");
      return decision({ action: "respond" });
    } },
  ]);
  expect(events.find(event => event.name === "tool.completed")).toMatchObject({ ok: true, meta: { operation: "read" } });
});

it("delivers complete table pages through the EA result window on an 8K model", async () => {
  const text = "漢".repeat(1500);
  const source = { ...first, rows: Array.from({ length: 5 }, () => ({ PrivateColumn: text })) };
  const { events } = await scenario(true, [
    { step: "execution.decision", output: decision(search) },
    { step: "execution.decision", output: decision({
      ...call("read_tables", "read", { table: first.name, limit: 100 }), workingDirectory: ".",
    }) },
    { step: "execution.decision", output: input => {
      const result = capsules(input, "runtime_execution_capability_result_v1").at(-1)?.result as {
        adapterResult: { result: { content: string } };
      };
      expect(result).not.toHaveProperty("presentation");
      const page = JSON.parse(result.adapterResult.result.content);
      expect(page).toMatchObject({ total: 5, nextOffset: 1, rows: [{ values: { PrivateColumn: text } }] });
      return decision({ action: "respond" });
    } },
  ], false, 8192, source);
  expect(events.find(event => event.name === "tool.completed")).toMatchObject({
    meta: { tableName: "Travel", tableRowsReturned: 1 },
  });
});

it("keeps personal data, references and both operations out of an ordinary EA chat by default", async () => {
  const { tables } = await scenario(false, [
    { step: "execution.decision", output: decision(search) },
    { step: "execution.decision", output: input => {
      expect(JSON.stringify([input.messages, input.format])).not.toMatch(/personal_tables_v1|manage_tables|read_tables|updateGuidance|HiddenCell|Travel/);
      return decision({ action: "respond" });
    } },
  ]);
  expect(tables).toHaveLength(1);
});
