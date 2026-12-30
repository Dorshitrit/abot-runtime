import { writeFile } from "node:fs/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { validateToolNormalInvocationInput } from "../../capabilities/normal-invocation/input-value.js";
import { buildToolCompletedEventMetadata } from "../../capabilities/tool-event-metadata.js";
import { createAgentDatabase } from "../../agent-database/index.js";
import { databaseScope } from "../../agent-database/file-store.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";
import * as associations from "../agents/session-association.js";
import { TABLE_SUPERVISOR_ROUTING_TEXT, tableProcedureGateText } from "../capabilities/agent-tables/documentation.js";
import { prepareAgentTables } from "../capabilities/agent-tables/request.js";
import { RequestToolResources } from "../capabilities/request-tool-resources.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { extendRequestRegistry } from "../capabilities/request-extension.js";
import { requiresRegisteredToolActionApproval } from "../adapters/registered-tool-normal-invocations/execution/approval.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { runRequestRunner } from "../request/runner.js";
import { createProjectFixture } from "./support/project-fixture.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./support/request-execution-scope.js";
import { supervisionStagedFixture } from "./support/supervision-staged-fixture.js";

const seed = { requestId: "request", sessionId: "session" };
const authority = resolveRequestExecutionPolicy("execution-agent-v1").authority;
const create = { mode: "write", operation: "create", argumentsJson: JSON.stringify({
  name: "Plans", columns: [{ name: "Task", type: "text" }], rows: [{ Task: "Private value" }],
}) };
const host = (executionId: string) => ({ executionAuthority: { toolPermissionMode: "ask" as const, executionId } });

async function setup() {
  const { close, config } = await createProjectFixture();
  onTestFinished(close);
  onTestFinished(() => { vi.restoreAllMocks(); });
  const database = createAgentDatabase({
    runtimeDirectory: config.paths.runtimeDir, environmentId: config.runtimeId, withLock: withFileLock,
  });
  await database.changeAccess({ enabled: true, expectedRevision: 0 });
  const resources = new RequestToolResources();
  onTestFinished(() => resources.dispose());
  const input = { config, seed, state: resources.state, resumed: false, authority, automation: false,
    resultBudget: () => ({ tokens: 4096 }) };
  return { database, input, resources };
}

it("excludes SUPER by default, Spark, scheduled and managed runs, detached requests, denial and unknown ownership", async () => {
  const { input } = await setup();
  const denied = async (overrides: Partial<Parameters<typeof prepareAgentTables>[0]>) =>
    expect(prepareAgentTables({ ...input, ...overrides })).resolves.toBeUndefined();
  await denied({ authority: resolveRequestExecutionPolicy("supervisor-worker-v1").authority });
  const policy = "supervisor-worker-v1";
  await denied({ authority: resolveRequestExecutionPolicy(policy).authority,
    seed: { ...seed, executionPolicySelection: { policy, source: "model_profile", primaryProfileId: "off" } } });
  await denied({ ...delegated, automation: true });
  await denied({ ...delegated, seed: { ...delegated.seed, sessionKind: "spark" } });
  await denied({ ...delegated, seed: { ...seed, executionPolicySelection: { ...delegatedProfile, primaryProfileId: "" } } });
  await denied({ seed: { ...seed, sessionKind: "spark" } });
  await denied({ seed: { ...seed, sessionId: "" } });
  await denied({ seed: { ...seed, scheduledExecution: {
    jobId: "job", runId: "run", title: "Scheduled test", scheduledAt: "2026-12-13T12:00:00Z", triggerType: "schedule",
  } } });
  await denied({ seed: { ...seed, effectPersistence: { beforeEffect: async () => {}, afterEffect: async () => {} } } });
  await denied({ automation: true });
  await denied({ resumed: true });
  await denied({ config: { ...input.config, plugins: { enabled: true, deny: ["agent_tables"] } } });
  const spy = vi.spyOn(associations, "readAgentAssociations");
  spy.mockResolvedValueOnce({ sessionIds: new Set([seed.sessionId]), requestIds: new Set() });
  await denied({});
  spy.mockResolvedValueOnce({ sessionIds: new Set(), requestIds: new Set([seed.requestId]) });
  await denied({});
  spy.mockRejectedValueOnce(new Error("unreadable"));
  await denied({});
  expect(await prepareAgentTables(input)).toBeDefined();
});

const delegatedProfile = {
  policy: "supervisor-worker-v1", source: "default", primaryProfileId: "reader", tables: "enabled",
} as const;
const delegated = {
  authority: resolveRequestExecutionPolicy(delegatedProfile.policy).authority,
  seed: { ...seed, executionPolicySelection: delegatedProfile },
};

it("enforces the delegated contract even for direct calls with forged controls", async () => {
  const { database, input } = await setup();
  const extension = (await prepareAgentTables({ ...input, ...delegated }))!;
  const { module } = extension;
  expect(module.definition.catalogGroups).toEqual(["tables"]);
  expect(module.normalInvocation.operations).toMatchObject([{
    operationId: "read_tables", effect: "read_only",
    input: { properties: { operation: { enum: ["catalog", "read", "trash"] } } },
  }, {
    operationId: "manage_tables", effect: "mixed",
    input: { properties: { operation: { enum: ["create", "rows", "schema", "delete", "restore"] } } },
  }, {
    operationId: "append_table_rows", effect: "mixed", selectionControlIds: ["table"],
    fixedParams: { mode: "append", operation: "rows" },
  }]);
  expect(await extension.reference!(["read_tables"])).toBeUndefined();
  expect(await extension.reference!(["manage_tables"])).toBeUndefined();
  for (const [mode, operations] of [
    ["read", ["create", "rows", "schema", "delete", "restore", "note_details", "notes"]],
    ["write", ["catalog", "read", "trash", "note_details", "notes"]],
    ["append", ["create", "read", "schema", "delete", "restore", "notes"]],
  ] as const) {
    for (const operation of operations) {
      expect(await module.implementation({ ...create, mode, operation }, host(operation)))
        .toMatchObject({ ok: false, errorCode: "table_operation_unavailable" });
    }
  }
  expect(await database.query({ kind: "catalog" })).toMatchObject({ tables: [] });
});

it("binds a delegated append to one delivered table identity without persisting the grant", async () => {
  const { database, input, resources } = await setup();
  const definition = JSON.parse(create.argumentsJson);
  const original = await database.change({ kind: "create", requestId: "old", ...definition });
  const extension = (await prepareAgentTables({ ...input, ...delegated }))!;
  const saved = resources.snapshot();
  const target = { table: "Plans" };
  expect(await extension.controlsReference!("manage_tables", target)).toBeUndefined();
  expect(await extension.controlsReference!("append_table_rows", { table: "Unknown" })).toBeUndefined();
  const offer = await extension.controlsReference!("append_table_rows", target);
  expect(offer?.data.insertSchema).toEqual({ ...target, columns: definition.columns });
  offer!.onDelivery(true);
  expect(resources.snapshot()).toEqual(saved);
  await database.change({ kind: "deleteTable", requestId: "remove", tableId: original.tableId, expectedRevision: original.revision });
  await database.change({ kind: "create", requestId: "new", ...definition });
  const params = { mode: "append", operation: "rows", ...target, rowsJson: JSON.stringify([{ Task: "New" }]) };
  expect(await extension.module.implementation(params, host("append"))).toMatchObject({ ok: false, errorCode: "table_reference_stale" });
  expect(await database.query({ kind: "catalog" })).toMatchObject({ tables: [{ name: "Plans", rowCount: 1 }] });
});

it("projects only current presence for SUPER, ignoring trash and empty journal text", async () => {
  const { database, input, resources } = await setup();
  const extension = (await prepareAgentTables({ ...input, ...delegated }))!;
  const original = resources.snapshot();
  const projections = new Set<string>();
  async function check(hasActiveTables: boolean, hasAgentNotes: boolean) {
    const reference = await extension.reference!();
    const text = tableProcedureGateText({ hasActiveTables, hasAgentNotes });
    expect(reference).toEqual({
      procedureGateText: text,
      ...(hasActiveTables ? {
        supervisorRouting: {
          toolName: "agent_tables", operationId: "read_tables", groupId: "tables", text: TABLE_SUPERVISOR_ROUTING_TEXT,
        },
      } : {}),
    });
    expect(text.trim()).not.toBe("");
    expect(text).not.toMatch(/Plans|Task|Private value|Private summary|Private details|hasActiveTables|hasAgentNotes|[{}]/);
    projections.add(text);
    expect(resources.snapshot()).toEqual(original);
  }
  await check(false, false);
  const table = await database.change({ kind: "create", requestId: "create", ...JSON.parse(create.argumentsJson) });
  await check(true, false);
  await database.change({ kind: "notes", requestId: "summary", notes: "Private summary", expectedRevision: 0 });
  await check(true, true);
  await database.change({ kind: "deleteTable", requestId: "trash", tableId: table.tableId, expectedRevision: table.revision });
  await database.change({ kind: "notes", requestId: "details", notes: "", details: "Private details", expectedRevision: 1 });
  await check(false, true);
  await database.change({ kind: "notes", requestId: "blank", notes: "  ", details: "\n", expectedRevision: 2 });
  await check(false, false);
  expect(projections.size).toBe(4);
});

it("omits SUPER presence when a granted store cannot be read", async () => {
  const { input } = await setup();
  const extension = (await prepareAgentTables({ ...input, ...delegated }))!;
  const { file } = databaseScope({
    runtimeDirectory: input.config.paths.runtimeDir, environmentId: input.config.runtimeId, withLock: withFileLock,
  });
  await writeFile(file, "{");
  expect(await extension.reference!()).toBeUndefined();
});

it("requires the original SUPER profile and a current grant across approval waits", async () => {
  const { database, input, resources } = await setup();
  const request = { ...input, ...delegated };
  const initial = (await prepareAgentTables(request))!;
  const saved = resources.snapshot();
  async function resume(currentProfile: Parameters<typeof prepareAgentTables>[0]["currentProfile"], primaryProfileId = "reader") {
    const restored = new RequestToolResources();
    onTestFinished(() => restored.dispose());
    restored.restore(saved);
    const result = await prepareAgentTables({
      ...request, currentProfile, resumed: true, state: restored.state,
      seed: { ...seed, executionPolicySelection: { ...delegatedProfile, primaryProfileId } },
    });
    restored.assertRestoredStateClaimed();
    return result;
  }
  const resumed = (await resume({ tables: "enabled" }))!;
  expect(await resumed.module.implementation(create, host("create"))).toMatchObject({ ok: true });
  expect(await resume(undefined)).toBeUndefined();
  expect(await resume({ tables: "disabled" })).toBeUndefined();
  expect(await resume({ tables: "enabled", policy: "execution-agent-v1" })).toBeUndefined();
  expect(await resume({ tables: "enabled", plugins: { deny: ["agent_tables"] } })).toBeUndefined();
  expect(await resume(delegatedProfile, "another")).toBeUndefined();
  await database.changeAccess({ enabled: false, expectedRevision: 1 });
  expect(await initial.reference!()).toBeUndefined();
  await database.changeAccess({ enabled: true, expectedRevision: 2 });
  expect(await initial.reference!()).toBeUndefined();
  expect(await resume(delegatedProfile)).toBeUndefined();
  expect(await initial.module.implementation(create, host("blocked-write")))
    .toMatchObject({ ok: false, errorCode: "table_access_revoked" });
  expect(await initial.module.implementation({ mode: "read", operation: "catalog", argumentsJson: "{}" }, host("late")))
    .toMatchObject({ ok: false, errorCode: "table_access_revoked" });
});

it("does not allow an identically named registration to inherit the native grant", async () => {
  const { database, input } = await setup();
  const extension = (await prepareAgentTables(input))!;
  const native = extendRequestRegistry(createConfiguredToolRegistry(undefined, []), extension.module, extension.automatic);
  const copy = createConfiguredToolRegistry(undefined, [extension.module]);
  const bound = (registry: typeof native) => {
    const registration = registry.listNormalInvocations!()[0]!;
    return { registration, operation: registration.contract.operations.find(op => op.operationId === "manage_tables")! };
  };
  const allowed = bound(native);
  const other = bound(copy);
  expect(requiresRegisteredToolActionApproval("ask", allowed, allowed)).toBe(false);
  expect(requiresRegisteredToolActionApproval("ask", other, other)).toBe(true);
  expect(requiresRegisteredToolActionApproval("ask", allowed, other)).toBe(true);
  const forced = { ...allowed, operation: { ...allowed.operation, approval: "always" as const } };
  expect(requiresRegisteredToolActionApproval("ask", allowed, forced)).toBe(true);
  expect(await extension.module.implementation({ ...create, mode: "read" }, host("read")))
    .toMatchObject({ ok: false, errorCode: "table_operation_unavailable" });
  expect(await extension.module.implementation(create)).toMatchObject({ ok: false });
  expect(await database.query({ kind: "catalog" })).toMatchObject({ tables: [] });
  const readOnly = (await extension.reference!(["read_tables"]))?.catalog;
  expect(Object.keys(readOnly?.operations ?? {})).toEqual(["read_tables"]);
  expect(readOnly?.updateGuidance).toEqual(expect.any(String));
  expect((await extension.reference!(["read_text"]))?.catalog).not.toHaveProperty("updateGuidance");
  expect(JSON.stringify(readOnly)).not.toContain("Create directly.");
});

it("refreshes target availability without listing names when the database changes mid-request", async () => {
  const { database, input } = await setup();
  const extension = (await prepareAgentTables(input))!;
  const empty = await extension.reference!([]);
  expect(empty?.search?.targetDescription).toBeUndefined();
  expect(empty?.catalog).not.toHaveProperty("names");
  expect(empty?.catalog).toMatchObject({
    guidance: expect.stringContaining("no active tables"), discovery: expect.not.stringContaining("read_tables"),
  });
  const before = await database.change({ kind: "create", requestId: "new", ...JSON.parse(create.argumentsJson) });
  const available = await extension.reference!([]);
  expect(available?.search?.targetDescription).toBeDefined();
  expect(available?.catalog).toMatchObject({ guidance: expect.stringContaining("by name") });
  expect(JSON.stringify(available?.catalog)).not.toContain("Plans");
  available!.search!.selectTarget("Plans");
  await database.change({ kind: "deleteTable", requestId: "remove", tableId: before.tableId, expectedRevision: before.revision });
  const removed = await extension.reference!(["manage_tables"]);
  expect(removed?.catalog).not.toHaveProperty("insertSchema");
  expect(removed?.search?.targetDescription).toBeUndefined();
  expect((await extension.reference!([]))?.catalog).toEqual(empty?.catalog);
});

it("rejects an EA append after the selected table was replaced with an identical one", async () => {
  const { database, input } = await setup();
  const extension = (await prepareAgentTables(input))!;
  const definition = JSON.parse(create.argumentsJson);
  const original = await database.change({ kind: "create", requestId: "original", ...definition });
  const initial = await extension.reference!([]);
  initial!.search!.selectTarget("Plans");
  const chosen = await extension.reference!(["manage_tables"]);
  expect(chosen?.catalog?.insertSchema).toEqual({ table: "Plans", columns: definition.columns });
  chosen!.optional!.onCatalogDelivery!(true);
  await database.change({ kind: "deleteTable", requestId: "remove", tableId: original.tableId, expectedRevision: original.revision });
  await database.change({ kind: "create", requestId: "replace", ...definition });
  const args = { table: "Plans", insert: [{ Task: "New" }] };
  await expect(extension.module.implementation({
    mode: "write", operation: "rows", argumentsJson: JSON.stringify(args),
  }, host("append"))).resolves.toMatchObject({ ok: false, errorCode: "table_reference_stale" });
  expect(await database.query({ kind: "catalog" })).toMatchObject({ tables: [{ name: "Plans", rowCount: 1 }] });
});

it("reports stale reads and conflicting edits without replaying the write or granting a new row reference", async () => {
  const { input } = await setup();
  const { module } = (await prepareAgentTables(input))!;
  const read = (id: string, selector: Record<string, unknown> = {}) => module.implementation({
    mode: "read", operation: "read", argumentsJson: JSON.stringify({ table: "Plans", ...selector }),
  }, host(id));
  const update = (id: string, row: string, task: string) => module.implementation({
    mode: "write", operation: "rows",
    argumentsJson: JSON.stringify({ table: "Plans", update: [{ row, values: { Task: task } }] }),
  }, host(id));
  expect(await module.implementation(create, host("create"))).toMatchObject({ ok: true });
  const missing = await update("missing-ref", "rPrevious", "Final");
  expect(missing.errorCode).toBe("table_reference_stale");
  const original = JSON.parse((await read("initial")).content).rows[0].row;
  expect(await update("first", original, "Changed")).toMatchObject({ ok: true });
  const conflict = await update("stale-edit", original, "Final");
  const stale = await read("stale-read", { row: original });
  expect(conflict.errorCode).toBe("revision_conflict");
  expect(stale.errorCode).toBe("table_reference_stale");
  for (const result of [missing, conflict, stale]) {
    expect(result).toMatchObject({ ok: false, error: result.content });
    expect(result.content).toContain("read_tables");
    expect(result.content).not.toContain(original);
    expect(result.content).not.toMatch(/rPrevious|Changed|Final/);
  }
  const fresh = JSON.parse((await read("refresh", {
    filters: [{ column: "Task", operator: "eq", value: "Changed" }],
  })).content);
  expect(fresh.rows).toHaveLength(1);
  expect(fresh.rows[0].row).not.toBe(original);
  expect(await update("retry", fresh.rows[0].row, "Final")).toMatchObject({ ok: true });
  expect(JSON.parse((await read("verify")).content).rows).toMatchObject([{ values: { Task: "Final" } }]);
});

it.each(["🧭", "\u0001"])("accepts both full Unicode fields in one serialized change (%j)", async character => {
  const { database, input } = await setup();
  const extension = (await prepareAgentTables(input))!;
  const write = extension.module.normalInvocation.operations.find(entry => entry.operationId === "manage_tables")!;
  const patch = { notes: character.repeat(800), details: character.repeat(8000) };
  const args = { operation: "notes", argumentsJson: JSON.stringify(patch) };
  expect(validateToolNormalInvocationInput(write, args).ok).toBe(true);
  (await extension.reference!(["manage_tables"]))!.optional!.onDelivery!(true);
  expect(await extension.module.implementation({ ...args, mode: "write" }, host("save"))).toMatchObject({ ok: true });
  expect(await database.query({ kind: "notes" })).toMatchObject(patch);
});

it("preserves the other operations' input bounds and checks notes size before parsing", async () => {
  const { input } = await setup();
  const extension = (await prepareAgentTables(input))!;
  for (const [operation, size] of [["create", 16_385], ["notes", 110_000]] as const) {
    const result = await extension.module.implementation({
      mode: "write", operation, argumentsJson: "{}".padEnd(size),
    }, host(operation));
    expect(result).toMatchObject({ ok: false, errorCode: "invalid_table_arguments" });
  }
});

it("honors the original or current model opt-out even when environment access is on", async () => {
  const { input, resources } = await setup();
  const profile = { policy: "execution-agent-v1", source: "model_profile", primaryProfileId: "selected" } as const;
  const denied = { ...profile, tables: "disabled" } as const;
  const selected = { ...input, seed: { ...seed, executionPolicySelection: profile } };
  await expect(prepareAgentTables({ ...input, seed: { ...seed, executionPolicySelection: denied } }))
    .resolves.toBeUndefined();
  expect(await prepareAgentTables(selected)).toBeDefined();
  const restored = new RequestToolResources();
  onTestFinished(() => restored.dispose());
  restored.restore(resources.snapshot());
  await expect(prepareAgentTables({
    ...selected, resumed: true, state: restored.state, currentProfile: denied,
  })).resolves.toBeUndefined();
  restored.assertRestoredStateClaimed();
});

it("resumes a delivered details page with the original access grant and no text in tool state", async () => {
  const { database, input, resources } = await setup();
  const details = "p".repeat(8000);
  await database.change({ kind: "notes", requestId: "seed", details, expectedRevision: 0 });
  const active = (await prepareAgentTables(input))!;
  const readPage = (offset: number) => ({ mode: "read", operation: "note_details", argumentsJson: JSON.stringify({ offset }) });
  const first = await active.module.implementation(readPage(0), host("first"));
  const { nextOffset } = JSON.parse(first.content);
  expect(nextOffset).toBeGreaterThan(0);
  const view = (await active.reference!(["read_tables"]))!.optional!;
  view.onDelivery!(true);
  view.onResultsDelivered!(id => id === "first");
  const saved = resources.snapshot();
  expect(JSON.stringify(saved)).not.toContain("pppp");
  const restored = new RequestToolResources();
  onTestFinished(() => restored.dispose());
  restored.restore(saved);
  const resumed = (await prepareAgentTables({ ...input, state: restored.state, resumed: true }))!;
  restored.assertRestoredStateClaimed();
  const page = await resumed.module.implementation(readPage(nextOffset), host("last"));
  expect(page.ok).toBe(true);
  expect(JSON.parse(page.content).details).toBe(details.slice(nextOffset));
  const finalView = (await resumed.reference!(["manage_tables"]))!.optional!;
  finalView.onDelivery!(true);
  finalView.onResultsDelivered!(id => id === "last");
  const result = await resumed.module.implementation({
    mode: "write", operation: "notes", argumentsJson: JSON.stringify({ details: "Edited" }),
  }, host("save"));
  expect(result.ok).toBe(true);
  expect(await database.query({ kind: "notes" })).toMatchObject({ revision: 2, details: "Edited" });
});

it("grants edits only for delivered notes, rejects stale edits and replays receipts without reapplying", async () => {
  const { database, input, resources } = await setup();
  const extension = (await prepareAgentTables(input))!;
  const save = (notes: string, id: string) => extension.module.implementation({
    mode: "write", operation: "notes", argumentsJson: JSON.stringify({ notes }),
  }, host(id));
  const reference = (await extension.reference!(["manage_tables"]))!.optional!;
  expect(reference.data).toMatchObject({ notes: "" });
  expect(await save("Guess", "guess")).toMatchObject({ ok: false, errorCode: "notes_not_in_context" });
  reference.onDelivery!(true);
  const result = await save("First note", "first");
  expect(result).toMatchObject({ ok: true });
  expect(JSON.stringify([result, resources.snapshot()])).not.toContain("First note");
  const next = (await extension.reference!(["manage_tables"]))!.optional!;
  expect(next.data.notes).toBe("First note");
  next.onDelivery!(true);
  await database.change({ kind: "notes", requestId: "manual", notes: "Newer", expectedRevision: 1 });
  expect(await save("Stale", "stale")).toMatchObject({
    ok: false, errorCode: "revision_conflict", content: expect.not.stringContaining("read_tables"),
  });
  (await extension.reference!(["manage_tables"]))!.optional!.onDelivery!(false);
  expect(await save("Hidden", "hidden")).toMatchObject({ ok: false, errorCode: "notes_not_in_context" });
  expect(await save("First note", "first")).toEqual(result);
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes: "Newer", revision: 2 });
  (await extension.reference!(["manage_tables"]))!.optional!.onDelivery!(true);
  expect(await save("", "clear")).toMatchObject({ ok: true });
  expect(await database.query({ kind: "notes" })).toMatchObject({ notes: "", revision: 3 });
  expect(await extension.reference!()).toBeUndefined();
});

it("keeps the current note once across three EA compactions without passing it into any summary", async () => {
  const { database, input } = await setup();
  const notes = "Private continuity marker";
  await database.change({ kind: "notes", requestId: "seed", notes, expectedRevision: 0 });
  const f = supervisionStagedFixture("execution-agent-v1", { oneSourcePerCompaction: true });
  const extension = (await prepareAgentTables({ ...input, seed: f.request }))!;
  const request = createTestRequestExecutionScopeWithCapabilities(f.request, () => ({
    ...f.request.workerCapabilities.provider, getDecisionReference: extension.reference,
  }));
  await runRequestRunner(request);
  const summaries = f.calls.filter(call => call.step === "context.compact");
  expect(summaries).toHaveLength(3);
  expect(JSON.stringify(summaries)).not.toContain(notes);
  const consumers = f.calls.filter(call => call.step === "execution.decision" || call.step === "execution.response");
  expect(consumers.at(-1)!.step).toBe("execution.response");
  for (const call of consumers) expect(JSON.stringify(call.messages).split(notes)).toHaveLength(2);
});

it("records table activity from successful pages and receipts without disclosing queries or cells", async () => {
  const { input } = await setup();
  const { module } = (await prepareAgentTables(input))!;
  const tool = module.definition.name;
  const definition = createConfiguredToolRegistry(undefined, [module]).getDefinition(tool)!;
  await module.implementation(create, host("create"));
  async function invoke(id: string, operation: string, args: object) {
    const params = { mode: operation === "read" ? "read" : "write", operation, argumentsJson: JSON.stringify(args) };
    const result = await module.implementation(params, host(id));
    const meta = buildToolCompletedEventMetadata({ tool, params }, { ...result, tool }, definition);
    expect(JSON.stringify(meta)).not.toMatch(/Private|Updated|argumentsJson|values/);
    return { result, meta };
  }
  const table = "Plans";
  const read = await invoke("read", "read", { table, search: "Private" });
  expect(read.meta).toMatchObject({ tableName: table, tableSearched: true, tableRowsReturned: 1 });
  const row = JSON.parse(read.result.content).rows[0].row;
  const update = (Task: string) => ({ table, update: [{ row, values: { Task } }] });
  expect((await invoke("noop", "rows", update("Private value"))).meta).toMatchObject({
    tableChanges: 0, stateAlreadySatisfied: true, mutationEvidence: false,
  });
  expect((await invoke("edit", "rows", update("Updated"))).meta).toMatchObject({
    tableName: table, tableChanges: 1, tableRowAction: "update", mutationEvidence: true,
  });
  const missing = await invoke("missing", "read", { table: "Private missing table", search: "Private" });
  expect(missing.meta).toEqual({ operation: "read", errorCode: "table_not_found" });
});

it("resumes references without copying cells, replays a save once and revokes stale grants across off/on", async () => {
  const { database, input, resources } = await setup();
  const active = (await prepareAgentTables(input))!;
  const first = await active.module.implementation(create, host("one"));
  expect(first.ok).toBe(true);
  const read = await active.module.implementation({ mode: "read", operation: "read", argumentsJson: '{"table":"Plans"}' }, host("two"));
  const row = JSON.parse(read.content).rows[0].row;
  const saved = resources.snapshot();
  expect(JSON.stringify(saved)).not.toMatch(/Private value|Plans/);
  async function resume(sessionId: string) {
    const restored = new RequestToolResources();
    onTestFinished(() => restored.dispose());
    restored.restore(saved);
    const extension = await prepareAgentTables({ ...input, state: restored.state, resumed: true, seed: { ...seed, sessionId } });
    restored.assertRestoredStateClaimed();
    return extension;
  }
  expect(await resume("other")).toBeUndefined();
  const resumed = (await resume(seed.sessionId))!;
  expect(await resumed.module.implementation(create, host("one"))).toEqual(first);
  const edit = { mode: "write", operation: "rows", argumentsJson: JSON.stringify({
    table: "Plans", update: [{ row, values: { Task: "Updated" } }],
  }) };
  const same = { ...edit, argumentsJson: edit.argumentsJson.replace("Updated", "Private value") };
  expect(await resumed.module.implementation(same, host("same"))).toMatchObject({
    ok: true, data: { mutationEvidence: false, stateAlreadySatisfied: true },
  });
  expect(await resumed.module.implementation(edit, host("three"))).toMatchObject({ ok: true, data: { mutationEvidence: true } });
  const restored = await resumed.reference!([]);
  expect(restored?.search?.targetDescription).toBeDefined();
  expect(restored?.catalog).not.toHaveProperty("names");
  expect(JSON.stringify(restored?.catalog)).not.toContain("Plans");
  await database.changeAccess({ enabled: false, expectedRevision: 1 });
  await database.changeAccess({ enabled: true, expectedRevision: 2 });
  expect(await resumed.reference!([])).toBeUndefined();
  expect(await resumed.module.implementation(edit, host("three"))).toMatchObject({ ok: false, errorCode: "table_access_revoked" });
  expect(await resume(seed.sessionId)).toBeUndefined();
  expect(await database.query({ kind: "catalog" })).toMatchObject({ tables: [{ name: "Plans", revision: 2 }] });
});
