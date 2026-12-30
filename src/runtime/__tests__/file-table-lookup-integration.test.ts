import { localNameSearchResult, LOCAL_NAME_SEARCH_PROTOCOL, LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } from "../../plugin-sdk/index.js";
import type { ToolModuleDeclaration } from "../../capabilities/tool-types.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import { createAgentDatabase } from "../../agent-database/index.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import type { RuntimeModelExecutionPolicy } from "../config/model-execution-policy.js";
import { createDefaultToolRegistry } from "../default-environment-adapters.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { handleRunRequest } from "../request/handler.js";
import {
  capsules, decision, filesystemScopeFixture, type FilesystemModelInput, type FilesystemScriptCall,
} from "./support/filesystem-scope-integration-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const lookup = "search_local_data";
const fileSearch = "search_file_names";
const tableSearch = "search_table_names";
const title = "ציוד לקמפינג";
const filename = title + ".txt";
const original = "אוהל\nמימייה\n";
const columns = [{ name: "פריט", type: "text" }];
const search = (workingDirectory: string, query = "קמפינג") => decision({
  action: lookup, workingDirectory, query,
});
const ask = decision({ action: "blocked", response: "Which list should I update?" });

async function fixture(options: {
  modules?: ToolModuleDeclaration[];
  tablesOff?: boolean; deny?: string; globalDeny?: string; tableName?: string;
  tables?: "enabled" | "disabled"; supervisor?: boolean;
} = {}) {
  const policy = options.supervisor ? "supervisor-worker-v1" : "execution-agent-v1";
  const f = await filesystemScopeFixture(policy, 32_000, ["local-search.local_search"]);
  onTestFinished(f.close);
  const root = f.config.paths.agentWorkDir;
  await writeFile(join(root, filename), original);
  await writeFile(join(root, "פגישות.txt"), "קמפינג");
  const database = createAgentDatabase({
    runtimeDirectory: f.config.paths.runtimeDir, environmentId: f.config.runtimeId, withLock: withFileLock,
  });
  const table = await database.change({
    kind: "create", requestId: "seed", name: options.tableName ?? title, columns, rows: [{ פריט: "סוללות" }],
  });
  await database.change({
    kind: "create", requestId: "unrelated", name: "יומן", columns, rows: [{ פריט: "קמפינג" }],
  });
  if (!options.tablesOff) await database.changeAccess({ enabled: true, expectedRevision: 0 });
  const approval = vi.fn(async () => ({ approved: false }));
  const scripted: RuntimeModelExecutionPolicy = {
    policy,
    ...(options.deny ? { plugins: { deny: [options.deny] } } : {}),
    ...(options.tables ? { tables: options.tables } : {}),
  };
  const runtimeConfig = {
    ...f.config, modelExecutionPolicies: { scripted },
    ...(options.globalDeny ? { plugins: { ...f.config.plugins, deny: [options.globalDeny] } } : {}),
  };
  const registry = options.modules ? createConfiguredToolRegistry(runtimeConfig, options.modules)
    : options.globalDeny ? createDefaultToolRegistry(runtimeConfig) : f.registry;
  let turn = 0;
  async function chat(input: string, steps: FilesystemScriptCall[], toolPermissionMode: "ask" | "full_plus" = "full_plus") {
    const script = f.script(steps);
    const start = f.events.length;
    await handleRunRequest({ send: (data: string) => f.events.push(JSON.parse(data)) } as unknown as WebSocket, {
      type: "run_request", requestId: "lookup-" + ++turn, sessionId: "filesystem-session",
      input, agentMode: "reasoning", toolPermissionMode, modelPreference: { profileId: "scripted", scope: "all" },
    }, {
      runtimeConfig, sessionStore: f.sessions, toolRegistry: registry, modelGatewayClient: script.model,
      toolApprovalController: { requestToolApproval: approval },
    });
    script.assertComplete();
    const calls = script.invoke.mock.calls.map(([input]) => input);
    const events = f.events.slice(start);
    return { calls, events, receipts: events.filter(event => event.name === "tool.completed") };
  }
  const rows = () => database.query({ kind: "rows", tableId: table.tableId });
  return { chat, approval, rows, root, database };
}

function expectLookupOffer(input: FilesystemModelInput) {
  if (typeof input.format !== "object" || !input.format) throw new Error("Expected a structured EA decision");
  const schema = input.format.schema as {
    properties: { decision: { anyOf: { properties: { action: { enum: string[] } }; required: string[] }[] } };
  };
  const action = schema.properties.decision.anyOf.find(item => item.properties.action.enum.includes(lookup));
  expect(action?.required).toEqual(expect.arrayContaining(["action", "workingDirectory", "query"]));
  const offers = capsules(input, "runtime_tool_search_results_v1").map(({ matches, indexedTools }) => [matches, indexedTools]);
  for (const member of [fileSearch, tableSearch]) {
    expect(JSON.stringify(input.format)).not.toContain(member);
    expect(JSON.stringify(offers)).not.toContain(member);
  }
}

function lookupResults(input: FilesystemModelInput) {
  const records = capsules(input, "runtime_execution_capability_result_v1");
  expect(records).toHaveLength(2);
  expect(new Set(records.map(record => record.invocationAttempt)).size).toBe(1);
  const results = records.map(record => record.result as {
    executionId: string; capabilityId: string; outcome: string; adapterResult: { result: { content: string } };
  });
  expect(new Set(results.map(result => result.executionId)).size).toBe(2);
  expect(results.map(result => result.capabilityId).sort()).toEqual([fileSearch, tableSearch]);
  return {
    files: results.find(result => result.capabilityId === fileSearch)!,
    tables: results.find(result => result.capabilityId === tableSearch)!,
  };
}

function page(result: ReturnType<typeof lookupResults>["files"]) {
  expect(result.outcome).toBe("succeeded");
  return JSON.parse(result.adapterResult.result.content) as { matches: string[]; truncated: boolean };
}

it("exposes only matching names on request and honors an explicit follow-up without another lookup", async () => {
  const { chat, root, rows, approval } = await fixture();
  const before = await rows();
  const first = await chat("תוסיף פנס לרשימת הציוד שלי לקמפינג.", [
    { step: "execution.decision", output: decision({ action: "search_tools", query: "manage_tables" }) },
    { step: "execution.decision", output: search(".") },
    { step: "execution.decision", output: ask },
  ]);
  const [initial, offered, found] = first.calls;
  expectLookupOffer(initial!);
  expectLookupOffer(offered!);
  expect(JSON.stringify(initial!.messages)).toContain(lookup);
  expect(JSON.stringify(first.calls.slice(0, 2).map(call => [call.messages, call.format]))).not.toContain(title);
  expect(capsules(offered!, "runtime_tool_search_results_v1").at(-1)?.matches).toEqual(
    expect.arrayContaining([expect.objectContaining({ capabilityId: "manage_tables" })]),
  );
  const { files, tables } = lookupResults(found!);
  expect(page(files)).toEqual({ matches: [filename], truncated: false });
  expect(page(tables)).toEqual({ matches: [title], truncated: false });
  expect(JSON.stringify(found!.messages)).not.toMatch(/פגישות|יומן|סוללות|אוהל|מימייה/);
  expect(first.receipts).toMatchObject([{ ok: true }, { ok: true }]);
  expect(await rows()).toEqual(before);
  expect(await readFile(join(root, filename), "utf8")).toBe(original);

  const next = await chat("לטבלה בלבד.", [
    { step: "execution.decision", output: decision({ action: "search_tools", query: "manage_tables", target: title }) },
    { step: "execution.decision", output: decision({
      action: "invoke_capability", capabilityId: "manage_tables", workingDirectory: ".",
      selectionControls: { operation: "rows", argumentsJson: JSON.stringify({ table: title, insert: [{ פריט: "פנס" }] }) },
    }) },
    { step: "execution.decision", output: decision({ action: "respond" }) },
    { step: "execution.response", output: "Added." },
  ]);
  expect(JSON.stringify(next.calls[0]!.messages)).not.toContain(filename);
  expect(capsules(next.calls[1]!, "personal_tables_v1")[0]?.insertSchema).toEqual({ table: title, columns });
  expect(next.receipts).toMatchObject([{ tool: "agent_tables", ok: true, meta: { tableRowAction: "insert" } }]);
  const after = await rows();
  if (!("rows" in after)) throw new Error("Expected table rows");
  expect(after.rows.map(row => Object.values(row.values))).toEqual([["סוללות"], ["פנס"]]);
  expect(await readFile(join(root, filename), "utf8")).toBe(original);
  expect(approval).not.toHaveBeenCalled();
});

it.each(["search_local_files", fileSearch, tableSearch, "zqxvnotacapability"])(
  "keeps the joint action available after searching for %s without offering members separately",
  async query => {
    const { chat } = await fixture();
    const { calls, receipts } = await chat("Which tools are available?", [
      { step: "execution.decision", output: decision({ action: "search_tools", query }) },
      { step: "execution.decision", output: ask },
    ]);
    for (const call of calls) expectLookupOffer(call);
    expect(JSON.stringify(calls.map(call => call.messages))).not.toContain(title);
    expect(receipts).toEqual([]);
  },
);

it("binds the file side to the selected working directory without a preceding tool search", async () => {
  const { chat, root } = await fixture();
  await mkdir(join(root, "trip"));
  await writeFile(join(root, "trip", filename), original);
  const { calls } = await chat("Find my lists in trip.", [
    { step: "execution.decision", output: search("trip") },
    { step: "execution.decision", output: ask },
  ]);
  const { files, tables } = lookupResults(calls[1]!);
  expect(page(files)).toEqual({ matches: ["trip/" + filename], truncated: false });
  expect(page(tables)).toEqual({ matches: [title], truncated: false });
});

it("keeps a table visible alongside a truncated file page and does not duplicate matches across terms", async () => {
  const { chat, root } = await fixture();
  for (let i = 0; i < 9; i++) await writeFile(join(root, title + i + ".md"), original);
  const { calls } = await chat("Find my equipment lists.", [
    { step: "execution.decision", output: search(".", "רשימת ציוד לקמפינג") },
    { step: "execution.decision", output: ask },
  ]);
  const { files, tables } = lookupResults(calls[1]!);
  const result = page(files);
  expect(result.truncated).toBe(true);
  expect(result.matches).toHaveLength(8);
  expect(new Set(result.matches).size).toBe(8);
  expect(page(tables)).toEqual({ matches: [title], truncated: false });
});

it("reports a genuine miss without exposing unrelated or hidden filenames", async () => {
  const { chat, root } = await fixture();
  await writeFile(join(root, ".private-list"), original);
  for (const directory of [".hidden", "dist", "node_modules"]) {
    await mkdir(join(root, directory), { recursive: true });
    await writeFile(join(root, directory, "private-list"), original);
  }
  const { calls } = await chat("Find my list.", [
    { step: "execution.decision", output: search(".", "private-list") },
    { step: "execution.decision", output: ask },
  ]);
  const { files, tables } = lookupResults(calls[1]!);
  expect(page(files)).toMatchObject({ matches: [], truncated: false });
  expect(page(tables)).toMatchObject({ matches: [], truncated: false });
  expect(JSON.stringify(calls[1]!.messages)).toContain("No matches across the searched sources.");
  expect(JSON.stringify(calls[1]!.messages)).not.toMatch(/\.hidden|\.private-list|פגישות|יומן|ציוד/);
});

it("reports a failed table lookup separately if access is revoked during file approval", async () => {
  const tableName = "טבלת קמפינג";
  const { chat, approval, database } = await fixture({ tableName });
  approval.mockImplementationOnce(async () => {
    await database.changeAccess({ enabled: false, expectedRevision: 1 });
    return { approved: true };
  });
  const { calls, receipts } = await chat("Find my list.", [
    { step: "execution.decision", output: search(".") },
    { step: "execution.decision", output: ask },
  ], "ask");
  expect(approval).toHaveBeenCalledOnce();
  expect(receipts.map(receipt => receipt.ok)).toEqual(expect.arrayContaining([true, false]));
  const { files, tables } = lookupResults(calls[1]!);
  expect(page(files)).toEqual({ matches: [filename], truncated: false });
  expect(tables.outcome).toBe("failed");
  expect(JSON.stringify(calls[1]!.messages)).not.toContain(tableName);
  expect(JSON.stringify(calls[1]!.format)).not.toContain(lookup);
});

it("does not inherit the automatic Tables grant when a user rejects the file lookup in Ask", async () => {
  const { chat, approval } = await fixture();
  const { calls, receipts, events } = await chat("Find my list.", [
    { step: "execution.decision", output: search(".") },
    { step: "execution.decision", output: ask },
  ], "ask");
  expect(approval).toHaveBeenCalledOnce();
  expect(events.some(event => event.name === "tool.approval.rejected")).toBe(true);
  expect(receipts).toMatchObject([{ tool: "agent_tables", ok: true }]);
  const { files, tables } = lookupResults(calls[1]!);
  expect(files).toMatchObject({ outcome: "failed", adapterResult: { code: "tool_approval_rejected" } });
  expect(JSON.stringify(calls[1]!.messages)).not.toContain(filename);
  expect(page(tables)).toEqual({ matches: [title], truncated: false });
});

it.each([
  { tablesOff: true },
  { tables: "disabled" as const },
  { deny: "local-search.local_search" },
  { deny: "agent_tables" },
  { deny: lookup },
  { globalDeny: lookup },
])("omits unavailable lookup from instructions and offers with %o", async options => {
  const { chat } = await fixture(options);
  const { calls } = await chat("Where are my lists?", [
    { step: "execution.decision", output: decision({ action: "search_tools", query: "files tables" }) },
    { step: "execution.decision", output: ask },
  ]);
  const wire = JSON.stringify(calls.map(call => [call.messages, call.format]));
  for (const id of [lookup, fileSearch, tableSearch]) expect(wire).not.toContain(id);
});

it("keeps the joint action and internal operations out of SUPER when both tools are enabled", async () => {
  const { chat } = await fixture({ supervisor: true, tables: "enabled" });
  const objective = "Find my lists.";
  const { calls } = await chat(objective, [
    { step: "supervisor.decision", output: decision({
      action: "invoke_role", roleId: "worker", objective, workerCapabilityScope: { catalogGroupIds: ["read", "tables"] },
    }) },
    { step: "worker.decision", output: input => workerFusedReply(input, { action: "return_result" }, "Done.").text },
    { step: "worker.result", output: "No records inspected." },
    { step: "supervisor.decision", output: decision({ action: "respond" }) },
    { step: "supervisor.decision", output: decision({ action: "respond" }) },
    { step: "supervisor.response", output: "Done." },
  ]);
  expect(calls.filter(call => call.modelStep === "supervisor.decision")).toHaveLength(4);
  const worker = calls.find(call => call.modelStep === "worker.decision")!;
  const format = JSON.stringify(worker.format);
  expect(format).toContain("search_local_files");
  expect(format).toContain("read_tables");
  const wire = JSON.stringify(calls.map(call => [call.messages, call.format]));
  for (const id of [lookup, fileSearch, tableSearch]) expect(wire).not.toContain(id);
});

function source(name: string, implementation: ToolModuleDeclaration["implementation"], compatible = true): ToolModuleDeclaration {
  return {
    definition: { pluginName: "third-party", name, description: "A local index", catalogGroups: [lookup] },
    normalInvocation: { version: 1, operations: [{
      operationId: name + "_discover", summary: "Find records by name", approval: "request_policy",
      ...(compatible ? { protocol: LOCAL_NAME_SEARCH_PROTOCOL } : {}),
      input: { type: "object", additionalProperties: false, required: ["query"],
        properties: { query: { type: "string", minLength: 1, maxLength: LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } } },
    }] },
    implementation,
  };
}

it("composes replacement sources by protocol alone, even without Tables or the bundled search plugin", async () => {
  const records = vi.fn(async () => localNameSearchResult(["record"], false));
  const tags = vi.fn(async () => localNameSearchResult(["tag"], false));
  const unrelated = vi.fn(async () => localNameSearchResult(["wrong"], false));
  const { chat } = await fixture({ tablesOff: true, modules: [
    source("records", records), source("tags", tags), source("other", unrelated, false),
  ] });
  const { calls, receipts } = await chat("Look for the item", [
    { step: "execution.decision", output: search(".", "item") },
    { step: "execution.decision", output: ask },
  ]);
  expectLookupOffer(calls[0]!);
  expect(receipts.map(entry => entry.tool).sort()).toEqual(["records", "tags"]);
  for (const handler of [records, tags]) {
    expect(handler).toHaveBeenCalledOnce();
    expect(handler).toHaveBeenCalledWith({ query: "item" }, expect.anything());
  }
  expect(unrelated).not.toHaveBeenCalled();
  expect(capsules(calls[1]!, "runtime_execution_capability_result_v1")).toHaveLength(2);
});

it.each([
  ["empty", localNameSearchResult([], false), true],
  ["one match", localNameSearchResult(["found"], false), false],
  ["truncated", localNameSearchResult([], true), false],
  ["malformed", { ok: true, content: "invalid", producedNewInformation: true }, false],
] as const)("uses one shared hint only for complete misses across replacement sources (%s)", async (_, other, hint) => {
  const { chat } = await fixture({ tablesOff: true, modules: [
    source("records", async () => localNameSearchResult([], false)),
    source("tags", async () => other),
  ] });
  const { calls } = await chat("Find my record.", [
    { step: "execution.decision", output: search(".") },
    { step: "execution.decision", output: ask },
  ]);
  const wire = JSON.stringify(calls[1]!.messages);
  expect(wire.split("No matches across the searched sources.").length - 1).toBe(hint ? 1 : 0);
  expect(capsules(calls[1]!, "runtime_execution_capability_result_v1")).toHaveLength(2);
});

it("keeps a malformed source distinct from a miss and strips non-name fields from successful pages", async () => {
  const { chat } = await fixture({ tablesOff: true, modules: [
    source("records", async () => ({ ok: true, content: "private row", producedNewInformation: true })),
    source("tags", async () => ({
      ok: true, content: JSON.stringify({ matches: ["visible"], truncated: false, body: "private row" }),
      summary: "private row", producedNewInformation: true,
    })),
  ] });
  const { calls, receipts } = await chat("Find my record.", [
    { step: "execution.decision", output: search(".") },
    { step: "execution.decision", output: ask },
  ]);
  expect(receipts.map(receipt => receipt.ok).sort()).toEqual([false, true]);
  const results = JSON.stringify(capsules(calls[1]!, "runtime_execution_capability_result_v1"));
  expect(results).toContain("visible");
  expect(results).toContain("source_lookup_incomplete");
  expect(results).not.toContain("private row");
});
