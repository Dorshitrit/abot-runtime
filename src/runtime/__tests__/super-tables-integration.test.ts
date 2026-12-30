import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type WebSocket from "ws";
import { createAgentDatabase } from "../../agent-database/index.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import { TABLE_SUPERVISOR_ROUTING_TEXT, tableProcedureGateText } from "../capabilities/agent-tables/documentation.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { createKnowledgeSkillsToolModule } from "../capabilities/knowledge-skills/tool-module.js";
import { buildRuntimeModelExecutionPolicy } from "../config/model-execution-policy.js";
import { isCapabilityBriefMessage } from "../context/capability-brief.js";
import { REQUEST_TOOL_RESULTS_MESSAGE_KIND, type RequestToolResult } from "../context/request-tool-results.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { handleRunRequest } from "../request/handler.js";
import {
  capsules, decision, filesystemScopeFixture, messages, type FilesystemModelInput, type FilesystemScriptCall,
} from "./support/filesystem-scope-integration-fixture.js";
import { workerFusedReply } from "./support/worker-evidence-script.js";
import { workerFusedSelectionSchemas } from "./support/worker-fused-decision-schema.js";
import { fixtureFileReader, fixtureFileWriter } from "./support/file-output-handler-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

const policy = "supervisor-worker-v1";
const presenceText = tableProcedureGateText({ hasActiveTables: true, hasAgentNotes: true });
const objective = "Check my travel plans.";
const privateData = /Destinations|PrivateCity|Reykjavik/;
const appendContext = "table_append_context_v1";
const excluded = /agent_notes_v1|Prefer quiet rooms|Private detail|note_details|update_notes|personal_tables_presence_v1|hasActiveTables|hasAgentNotes/i;
const tableOperations = {
  read_tables: ["catalog", "read", "trash"],
  manage_tables: ["create", "rows", "schema", "delete", "restore"],
} as const;

function wire(input: FilesystemModelInput) {
  return JSON.stringify([input.messages, input.format]);
}

async function run(enabled: boolean, tables: string | undefined, steps: FilesystemScriptCall[], prompt = objective,
  options: { overflowAppendContext?: boolean } = {}) {
  const f = await filesystemScopeFixture(policy, 32_000, ["fixture-files.read_file", "fixture-files.write_file"]);
  const toolRegistry = createConfiguredToolRegistry(f.config, [
    createKnowledgeSkillsToolModule(), fixtureFileReader, fixtureFileWriter,
  ]);
  onTestFinished(f.close);
  const database = createAgentDatabase({
    runtimeDirectory: f.config.paths.runtimeDir, environmentId: f.config.runtimeId, withLock: withFileLock,
  });
  if (enabled) await database.changeAccess({ enabled: true, expectedRevision: 0 });
  await database.change({ kind: "notes", requestId: "seed", expectedRevision: 0,
    notes: "Prefer quiet rooms", details: "Private detail" });
  await database.change({ kind: "create", requestId: "seed-table", name: "Destinations",
    columns: [{ name: "PrivateCity", type: "text" }, { name: "Cost", type: "number" }], rows: [{ PrivateCity: "Reykjavik" }] });
  const profile = buildRuntimeModelExecutionPolicy({ execution: { policy, tables } });
  if (!profile) throw new Error("Expected a SUPER profile");
  const approval = vi.fn(async () => ({ approved: false }));
  const script = f.script([
    ...steps,
    { step: "supervisor.decision", output: decision({ action: "respond" }) },
    { step: "supervisor.response", output: "Done." },
  ]);
  let overflowed = false;
  if (options.overflowAppendContext) {
    const count = vi.mocked(script.model.countInputTokens!);
    const original = count.getMockImplementation()!;
    count.mockImplementation(async input => {
      const result = await original(input);
      if (!result || !JSON.stringify(input.messages).includes(appendContext)) return result;
      overflowed = true;
      return { ...result, inputTokens: 40_000 };
    });
  }
  await handleRunRequest({ send: (data: string) => f.events.push(JSON.parse(data)) } as unknown as WebSocket, {
    type: "run_request", requestId: "table-access", sessionId: "filesystem-session", input: prompt,
    agentMode: "reasoning", toolPermissionMode: "ask", modelPreference: { profileId: "scripted", scope: "all" },
  }, {
    runtimeConfig: {
      ...f.config,
      // The selected profile must not inherit the default model's opt-in.
      models: { ...f.config.models!, defaults: { profileId: "unselected" }, profiles: {
        ...f.config.models!.profiles, unselected: { ...f.config.models!.profiles!.scripted!, model: "unselected" },
      } },
      modelExecutionPolicies: { scripted: profile, unselected: { policy, tables: "enabled" } },
    },
    sessionStore: f.sessions, toolRegistry, modelGatewayClient: script.model,
    toolApprovalController: { requestToolApproval: approval },
  });
  script.assertComplete();
  if (options.overflowAppendContext) expect(overflowed).toBe(true);
  expect(approval).not.toHaveBeenCalled();
  const calls = script.invoke.mock.calls.map(([input]) => input);
  expect(calls.map(input => input.modelStep)).toEqual([
    "supervisor.decision", ...steps.map(step => step.step), "supervisor.decision", "supervisor.response",
  ]);
  for (const call of calls) expect(wire(call)).not.toMatch(excluded);
  for (const [i, call] of calls.entries()) {
    const routing = messages(call).filter(m => m.content.includes(TABLE_SUPERVISOR_ROUTING_TEXT));
    if (i === 1 && enabled && tables === "enabled") {
      expect(routing).toEqual([{ role: "system", content: TABLE_SUPERVISOR_ROUTING_TEXT }]);
      expect(messages(call).slice(-2)).toEqual([...routing, { role: "user", content: prompt }]);
    } else {
      expect(routing).toEqual([]);
    }
    const hints = messages(call).filter(m => m.content.includes(presenceText));
    if (i === 0 && enabled && tables === "enabled") {
      expect(hints).toEqual([{ role: "system", content: presenceText }]);
      expect(messages(call).at(-1)).toMatchObject({ role: "user", content: prompt });
    } else {
      expect(hints).toEqual([]);
      expect(wire(call)).not.toMatch(/Agent Notes/i);
    }
  }
  const receipts = f.events.filter(event => event.name === "tool.completed" && event.tool === "agent_tables");
  return { calls, receipts, database };
}

function directWorker(group: string, assignment = objective): FilesystemScriptCall {
  return { step: "supervisor.decision", output: decision({
    action: "invoke_role", roleId: "worker", objective: assignment, workerCapabilityScope: { catalogGroupIds: [group] },
  }) };
}

function expectTablesBrief(input: FilesystemModelInput) {
  expect(JSON.stringify(input.format)).toContain('"tables"');
  const briefs = messages(input).filter(isCapabilityBriefMessage);
  expect(briefs).toHaveLength(1);
  const brief = briefs[0]!.content;
  expect(brief).toMatch(/\btables:\s+agent_tables\b/);
  expect(brief).toMatch(/\bread:[^|\n]*\bfixture-files\b/);
  expect(brief).toMatch(/\bwrite:[^|\n]*\bfixture-files\b/);
  const descriptions = brief.split(/\n| \| /).filter(entry => /\bagent_tables:\s/.test(entry));
  expect(descriptions).toHaveLength(1);
  expect(descriptions[0]).toMatch(/\blists?\b/i);
  expect(descriptions[0]).toMatch(/\brecords?\b/i);
  expect(descriptions[0]).not.toMatch(/read_file|write_file|fixture-files|filesystem/i);
  expect(wire(input)).not.toMatch(/read_tables|manage_tables|append_table_rows|argumentsJson|rowsJson|insertSchema|columnOffset/);
  expect(wire(input)).not.toMatch(privateData);
}

function expectTableControls(input: FilesystemModelInput, capabilityId: keyof typeof tableOperations) {
  type Controls = { required: string[]; properties: { operation: { enum: string[] }; argumentsJson: { type: string } } };
  if (typeof input.format !== "object" || !input.format) throw new Error("Expected structured controls");
  const schema = input.format.schema as {
    properties: { decision: { anyOf: { properties: { controls?: Controls } }[] } };
  };
  const variants = schema.properties.decision.anyOf.flatMap(variant => variant.properties.controls ?? []);
  expect(variants).toHaveLength(1);
  const controls = variants[0]!;
  expect([...controls.required].sort()).toEqual(["argumentsJson", "operation"]);
  expect(Object.keys(controls.properties).sort()).toEqual(["argumentsJson", "operation"]);
  expect(controls.properties.argumentsJson.type).toBe("string");
  expect([...controls.properties.operation.enum].sort()).toEqual([...tableOperations[capabilityId]].sort());
}

function tableCall(
  capabilityId: keyof typeof tableOperations,
  operation: string,
  operationObjective: string,
  args: Record<string, unknown> | ((input: FilesystemModelInput) => Record<string, unknown>),
): FilesystemScriptCall[] {
  return [
    { step: "worker.decision", output: input => workerFusedReply(input, {
      action: "invoke_capability", capabilityId, operationObjective, intent: "Apply the requested table operation.",
    }).text },
    { step: "capability.controls", output: input => {
      expectTableControls(input, capabilityId);
      const argumentsJson = JSON.stringify(typeof args === "function" ? args(input) : args);
      return decision({ action: "invoke_capability", controls: { operation, argumentsJson } });
    } },
  ];
}

const done: FilesystemScriptCall = {
  step: "worker.decision", output: input => workerFusedReply(input, { action: "return_result" }, "Checked.").text,
};

function inspectScope(group: string): FilesystemScriptCall[] {
  return [
    directWorker(group), done, { step: "worker.result", output: "No records inspected." },
    // This inspection stops before a tool runs. The next turn reconsiders this proposal.
    { step: "supervisor.decision", output: decision({ action: "respond" }) },
  ];
}

it.each([false, true])("SUPER scopes catalog and row reads to the selected Worker (planned %s)", async planned => {
  const route: FilesystemScriptCall[] = planned ? [
    { step: "supervisor.decision", output: decision({ action: "create_plan",
      plan: { summary: objective, items: [{
        title: "Check plans", objective, workerCapabilityScope: { catalogGroupIds: ["tables"] },
      }] } }) },
  ] : [directWorker("tables")];
  const steps: FilesystemScriptCall[] = [
    ...route,
    ...tableCall("read_tables", "catalog", "Find tables related to travel plans.", {}),
    ...tableCall("read_tables", "read", "Read the Destinations table.", { table: "Destinations" }),
    done,
  ];
  const { calls, receipts } = await run(true, "enabled", steps);
  expect(wire(calls[0]!)).not.toMatch(/read_tables|manage_tables|append_table_rows|agent_tables/);
  const firstWorker = calls.findIndex(input => input.modelStep === "worker.decision");
  expect(firstWorker).toBe(2);
  for (const input of calls.slice(1, firstWorker)) expectTablesBrief(input);
  for (const input of calls.slice(0, firstWorker + 2)) expect(wire(input)).not.toMatch(privateData);
  for (const input of calls.slice(0, firstWorker + 1)) {
    expect(wire(input)).not.toMatch(/argumentsJson|rowsJson|columnOffset|insertSchema/);
  }
  const workers = calls.filter(input => input.modelStep === "worker.decision");
  for (const input of workers.slice(0, 2)) {
    const variants = workerFusedSelectionSchemas(input.format);
    const batch = variants.find(choice => choice.properties?.invocations)?.properties?.invocations;
    expect(JSON.stringify(batch)).toContain("read_tables");
    expect(JSON.stringify(batch)).toContain("manage_tables");
    expect(JSON.stringify(batch)).not.toContain("append_table_rows");
    const choices = variants.filter(choice => choice.properties?.capabilityId);
    const ordinary = choices.filter(choice => !choice.properties?.selectionControls);
    expect(ordinary.map(choice => choice.properties?.capabilityId)).toEqual([
      expect.objectContaining({ enum: expect.arrayContaining(["read_tables", "manage_tables"]) }),
    ]);
    expect(choices.filter(choice => choice.properties?.selectionControls)).toMatchObject([{
      properties: { capabilityId: { enum: ["append_table_rows"] }, selectionControls: { required: ["table"] } },
    }]);
    expect(JSON.stringify(input.format)).not.toMatch(/argumentsJson|rowsJson|read_one_file|write_complete_file/);
  }
  for (const input of calls.filter(input => input.modelStep === "capability.controls")) {
    expect(capsules(input, appendContext)).toEqual([]);
    const controlsInput = wire(input);
    expect(controlsInput).toMatch(/\bsearch\b/);
    expect(controlsInput).toMatch(/\boffset\b/);
    expect(controlsInput).toMatch(/\bcolumnOffset\b/);
    expect(controlsInput).not.toMatch(/PrivateCity|Reykjavik/);
  }
  expect(JSON.stringify(workers[1]!.messages)).toContain("Destinations");
  expect(wire(workers[1]!)).not.toMatch(/PrivateCity|Reykjavik/);
  expect(JSON.stringify(workers[2]!.messages)).toContain("Reykjavik");
  expect(receipts).toMatchObject([
    { ok: true, meta: { operation: "catalog" } },
    { ok: true, meta: { operation: "read", tableName: "Destinations", tableRowsReturned: 1 } },
  ]);
});

function appendCity(prompt: string, rowsJson = JSON.stringify([{ PrivateCity: "Oslo" }]), table = "Destinations"): FilesystemScriptCall[] {
  return [
    { step: "worker.decision", output: input => workerFusedReply(input, {
      action: "invoke_capability", capabilityId: "append_table_rows", operationObjective: prompt,
      intent: "Add Oslo.", selectionControls: { table },
    }).text },
    { step: "capability.controls", output: input => {
      expect(capsules(input, "runtime_worker_capability_execution_assignment")).toMatchObject([{
        pendingCapabilitySelection: {
          capabilityId: "append_table_rows", selectionControls: { table },
          remainingControls: { required: ["rowsJson"] },
        },
      }]);
      expect(JSON.stringify(input.format)).toContain('"rowsJson"');
      expect(JSON.stringify(input.format)).not.toMatch(/"table"|"operation"|"argumentsJson"/);
      return decision({ action: "invoke_capability", controls: { rowsJson } });
    } },
  ];
}

it("appends once without a table read and delivers only the selected schema to Controls", async () => {
  const prompt = "Add Oslo to Destinations.";
  const { calls, receipts, database } = await run(true, "enabled", [directWorker("tables", prompt), ...appendCity(prompt), done], prompt);
  const deliveries = calls.flatMap(input => capsules(input, appendContext).map(reference => ({
    step: input.modelStep, authority: reference.authority, schema: reference.insertSchema,
  })));
  expect(deliveries).toEqual([{
    step: "capability.controls", authority: "passive_reference",
    schema: { table: "Destinations", columns: [{ name: "PrivateCity", type: "text" }, { name: "Cost", type: "number" }] },
  }]);
  for (const input of calls) {
    expect(wire(input)).not.toContain("Reykjavik");
    if (input.modelStep !== "capability.controls") expect(wire(input)).not.toContain(appendContext);
  }
  expect(wire(calls.find(input => input.modelStep === "worker.decision")!)).not.toContain("PrivateCity");
  expect(receipts).toMatchObject([{
    ok: true, meta: { operation: "rows", tableName: "Destinations", tableRowAction: "insert", mutationEvidence: true },
  }]);
  const catalog = await database.query({ kind: "catalog", search: "Destinations" });
  if (!("tables" in catalog)) throw new Error("Expected a table catalog");
  const saved = catalog.tables[0]!;
  const column = saved.columns[0]!.id;
  expect(await database.query({ kind: "rows", tableId: saved.id })).toMatchObject({
    total: 2, rows: [{ values: { [column]: "Reykjavik" } }, { values: { [column]: "Oslo" } }],
  });
});

// Node 20 lacks the reviver source. It must reject the literal before a quoted retry can write.
const hasNumberSource = JSON.parse("1.0000000000000001", (_key, _value, context?: { source?: string }) =>
  context?.source) === "1.0000000000000001";

function decimalAppend(prompt: string, table: string, amount: string, rows: (token: string) => string) {
  return [
    ...appendCity(prompt, rows(amount), table),
    ...(hasNumberSource ? [] : appendCity(prompt, rows(JSON.stringify(amount)), table)),
  ];
}

const literalRejection = hasNumberSource ? [] : [{ ok: false, meta: { errorCode: "invalid_value" } }];

it("keeps both amounts exact and rejects unsupported numeric tokens before writing any rows", async () => {
  const prompt = "Add two destinations with their costs.";
  const exact = "9007199254740993.0000000000000001";
  const { receipts, database } = await run(true, "enabled", [
    directWorker("tables", prompt),
    ...decimalAppend(prompt, "Destinations", exact, token =>
      `[{"PrivateCity":"Oslo","Cost":${token}},{"PrivateCity":"Bergen","Cost":"13458.08"}]`),
    done,
  ], prompt);
  expect(receipts).toMatchObject([...literalRejection, { ok: true, meta: { tableRowAction: "insert", tableChanges: 2 } }]);
  const catalog = await database.query({ kind: "catalog", search: "Destinations" });
  if (!("tables" in catalog)) throw new Error("Expected a table catalog");
  const saved = catalog.tables[0]!;
  const cost = saved.columns[1]!.id;
  expect(await database.query({ kind: "rows", tableId: saved.id })).toMatchObject({
    total: 3, rows: [{}, { values: { [cost]: exact } }, { values: { [cost]: "13458.08" } }],
  });
});

it.each(["read", "create"])("keeps exact amounts after a %s when the append schema is omitted", async prior => {
  const table = prior === "read" ? "Destinations" : "New costs";
  const prompt = "Add an exact amount to " + table;
  const prepare = prior === "read"
    ? tableCall("read_tables", "read", "Read the table.", { table })
    : tableCall("manage_tables", "create", "Create the table.", {
        name: table, columns: [{ name: "Cost", type: "number" }],
      });
  const { calls, receipts, database } = await run(true, "enabled", [
    directWorker("tables", prompt), ...prepare,
    ...decimalAppend(prompt, table, "1.0000000000000001", token => `[{"Cost":${token}}]`), done,
  ], prompt, { overflowAppendContext: true });
  for (const call of calls) expect(capsules(call, appendContext)).toEqual([]);
  expect(receipts).toMatchObject([{ ok: true, meta: { operation: prior } }, ...literalRejection,
    { ok: true, meta: { tableRowAction: "insert", tableChanges: 1 } }]);
  const catalog = await database.query({ kind: "catalog", search: table });
  if (!("tables" in catalog)) throw new Error("Expected a table catalog");
  const saved = catalog.tables[0]!;
  const cost = saved.columns.find(column => column.name === "Cost")!.id;
  const page = await database.query({ kind: "rows", tableId: saved.id });
  if (!("rows" in page)) throw new Error("Expected a table page");
  expect(page.total).toBe(prior === "read" ? 2 : 1);
  expect(page.rows.at(-1)!.values[cost]).toBe("1.0000000000000001");
});

it("rejects the old delegated insert-only route even after a read and permits one selected append", async () => {
  const prompt = "Add Oslo to Destinations.";
  const { receipts, database } = await run(true, "enabled", [
    directWorker("tables", prompt),
    ...tableCall("read_tables", "read", "Read Destinations.", { table: "Destinations" }),
    ...tableCall("manage_tables", "rows", prompt, { table: "Destinations", insert: [{ PrivateCity: "Oslo" }] }),
    ...appendCity(prompt), done,
  ], prompt);
  expect(receipts).toMatchObject([
    { ok: true, meta: { operation: "read" } },
    { ok: false, meta: { errorCode: "table_operation_unavailable" } },
    { ok: true, meta: { tableRowAction: "insert", tableChanges: 1 } },
  ]);
  expect(await database.query({ kind: "catalog" })).toMatchObject({ tables: [{ rowCount: 2 }] });
});

it("does not coerce a numeric literal in a text column", async () => {
  const prompt = "Add Oslo to Destinations.";
  const { receipts, database } = await run(true, "enabled", [
    directWorker("tables", prompt), ...appendCity(prompt, '[{"PrivateCity":123.45}]'),
    { step: "worker.decision", output: input => workerFusedReply(input, {
      action: "return_failure", reason: "Invalid text value.",
    }).text },
  ], prompt);
  expect(receipts).toMatchObject([{ ok: false, meta: { errorCode: "invalid_text" } }]);
  expect(await database.query({ kind: "catalog" })).toMatchObject({ tables: [{ rowCount: 1 }] });
});

it("does not authorize an append when the provider input omits its schema for space", async () => {
  const prompt = "Add Oslo to Destinations.";
  const { calls, receipts, database } = await run(true, "enabled", [
    directWorker("tables", prompt), ...appendCity(prompt),
    { step: "worker.decision", output: input => workerFusedReply(input, {
      action: "return_failure", reason: "The table has not been read.",
    }).text },
  ], prompt, { overflowAppendContext: true });
  for (const input of calls) expect(capsules(input, appendContext)).toEqual([]);
  expect(receipts).toMatchObject([{ ok: false, meta: { operation: "rows", errorCode: "table_reference_stale" } }]);
  expect(await database.query({ kind: "catalog", search: "Destinations" })).toMatchObject({
    tables: [{ name: "Destinations", rowCount: 1 }],
  });
});

it("creates a table, reads a row and edits that exact row through SUPER controls in Ask", async () => {
  const prompt = "Create a travel list with Oslo, check the entry and replace Oslo with Bergen.";
  const table = "Travel list";
  const { calls, receipts, database } = await run(true, "enabled", [
    directWorker("tables", prompt),
    ...tableCall("manage_tables", "create", "Create Travel list with Oslo in the City column.", {
      name: table, columns: [{ name: "City", type: "text" }], rows: [{ City: "Oslo" }],
    }),
    ...tableCall("read_tables", "read", "Find the Oslo row in Travel list.", { table }),
    ...tableCall("manage_tables", "rows", "Replace Oslo with Bergen in the identified row.", input => {
      const results = capsules(input, REQUEST_TOOL_RESULTS_MESSAGE_KIND)
        .flatMap(source => source.results as RequestToolResult[]);
      const receipt = results.find(result => result.capabilityId === "read_tables")?.adapterResult;
      if (receipt?.kind !== "registered_tool_execution_result_v1") throw new Error("Missing table read");
      const page = JSON.parse(receipt.result.content);
      expect(page).toMatchObject({ table, rows: [{ row: expect.any(String), values: { City: "Oslo" } }] });
      return { table, update: [{ row: page.rows[0].row, values: { City: "Bergen" } }] };
    }),
    done,
  ], prompt);
  for (const input of calls) expect(wire(input)).not.toMatch(privateData);
  expect(receipts).toMatchObject([
    { ok: true, meta: { operation: "create", tableName: table, mutationEvidence: true } },
    { ok: true, meta: { operation: "read", tableName: table, tableRowsReturned: 1 } },
    { ok: true, meta: { operation: "rows", tableName: table, tableRowAction: "update", mutationEvidence: true } },
  ]);
  const catalog = await database.query({ kind: "catalog", search: table });
  if (!("tables" in catalog)) throw new Error("Expected a table catalog");
  expect(catalog.tables).toMatchObject([{ name: table, rowCount: 1, updatedBy: "agent" }]);
  const saved = catalog.tables[0]!;
  expect(await database.query({ kind: "rows", tableId: saved.id })).toMatchObject({
    rows: [{ values: { [saved.columns[0]!.id]: "Bergen" } }],
  });
});

it.each([
  ["read", "read_one_file"],
  ["write", "write_complete_file"],
])("keeps Tables outside a SUPER %s assignment even after opt-in", async (group, offered) => {
  const { calls, receipts } = await run(true, "enabled", inspectScope(group));
  expect(JSON.stringify(calls[1]!.format)).toContain('"tables"');
  const worker = calls.find(input => input.modelStep === "worker.decision")!;
  expect(JSON.stringify(worker.format)).toContain(`"${offered}"`);
  expect(wire(worker)).not.toMatch(/read_tables|manage_tables|append_table_rows|agent_tables|personal_tables_v1/);
  for (const input of calls) expect(wire(input)).not.toMatch(privateData);
  expect(receipts).toEqual([]);
});

it.each([
  [true, undefined],
  [true, "disabled"],
  [false, "enabled"],
] as const)("hides Tables without both opt-ins (environment %s, profile %s)", async (environment, tables) => {
  const { calls, receipts } = await run(environment, tables, inspectScope("read"));
  for (const input of calls) {
    expect(wire(input)).not.toContain('"tables"');
    expect(wire(input)).not.toMatch(/read_tables|manage_tables|append_table_rows|agent_tables|personal_tables_v1/);
    expect(wire(input)).not.toMatch(privateData);
  }
  expect(receipts).toEqual([]);
});
