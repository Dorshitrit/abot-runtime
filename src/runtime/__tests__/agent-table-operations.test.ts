import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createAgentDatabase, createAgentTableAccess } from "../../agent-database/index.js";
import type { Fields } from "../../agent-database/contracts.js";
import { createTableOperations } from "../capabilities/agent-tables/operations.js";
import type { ExecutionResultBudget } from "../steps/execution-agent/capability-result-budget.js";
import { estimateTextTokens } from "../context/token-estimator.js";

const table = "Expenses";
const initial = {
  name: table, description: "Travel budget",
  columns: [
    { name: "City", type: "text" }, { name: "Cost", type: "number" },
    { name: "Booked", type: "boolean" }, { name: "Unit", type: "choice", options: ["USD", "JPY"] },
  ],
  rows: [
    { City: "Kyoto", Cost: "12.30", Unit: "USD", Booked: false },
    { City: "Tokyo", Cost: 14, Unit: "USD", Booked: true },
  ],
};

async function setup(budget: ExecutionResultBudget = { tokens: 16_000 }) {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "agent-operations-"));
  onTestFinished(() => rm(runtimeDirectory, { recursive: true, force: true }));
  const options = {
    runtimeDirectory, environmentId: "test",
    withLock: async <T>(_path: string, run: () => Promise<T>) => run(),
  };
  const web = createAgentDatabase(options);
  const access = await web.changeAccess({ enabled: true, expectedRevision: 0 });
  const db = createAgentTableAccess(options, access.revision);
  function open(snapshot?: unknown) {
    const operations = createTableOperations(db, budget, snapshot);
    const run = (operation: string, args: Fields, id: string = randomUUID()) => operations.execute(operation, args, id);
    async function deliver(...ids: string[]) {
      const view = await operations.context();
      view.onDelivery(true);
      view.onResultsDelivered(id => ids.includes(id));
    }
    const read = async (args: Fields = {}) => await run("read", { table, ...args }) as {
      rows: { row: string; values: Fields; nextStart?: Record<string, number> }[];
      total: number; nextOffset?: number; nextColumnOffset?: number;
    };
    const trash = async () => (await run("trash", {}) as { items: { item: string }[] }).items;
    return { ...operations, run, read, trash, deliver };
  }
  return { web, open, ...open() };
}

test("only a delivered structure enables one append and never authorizes an edit, deletion or restored grant", async () => {
  const { open, run, read } = await setup();
  await run("create", initial);
  const scope = open();
  const stale = { code: "table_reference_stale" };
  const append = { table, insert: [{ City: "Lima", Unit: "USD" }] };
  const view = await scope.context(table);
  expect(view.insertSchema).toEqual({ table, columns: initial.columns });
  view.onCatalogDelivery(false);
  await expect(scope.run("rows", append)).rejects.toMatchObject(stale);
  view.onCatalogDelivery(true);
  await expect(open(scope.snapshot()).run("rows", append)).rejects.toMatchObject(stale);
  await expect(scope.run("delete", { table })).rejects.toMatchObject(stale);
  await expect(scope.run("schema", { table, name: "Other" })).rejects.toMatchObject(stale);
  await expect(scope.run("rows", { ...append, delete: ["r1"] })).rejects.toMatchObject(stale);
  await expect(scope.run("rows", { ...append, update: [{ row: "r1", values: {} }] })).rejects.toMatchObject(stale);
  const receipt = await scope.run("rows", append, "once");
  expect(await scope.run("rows", append, "once")).toEqual(receipt);
  await expect(scope.run("rows", append)).rejects.toMatchObject(stale);
  expect((await read()).total).toBe(3);
});

test("an append cannot follow a stale, undisclosed or partial schema", async () => {
  const { open, run } = await setup();
  await run("create", initial);
  const scope = open();
  const append = { table, insert: [{ Cost: 1 }] };
  (await scope.context(table)).onCatalogDelivery(true);
  await run("schema", { table, columns: [{ column: "City", name: "Town" }] });
  await expect(scope.run("rows", append)).rejects.toMatchObject({ code: "table_reference_stale" });
  expect((await scope.context("Unknown")).insertSchema).toBeUndefined();
  await run("create", { name: "Wide", columns: Array.from({ length: 50 }, (_, index) =>
    ({ name: "Column " + index, type: "text" })) });
  const view = await scope.context("Wide");
  expect(view.insertSchema).toBeUndefined();
  view.onCatalogDelivery(true);
  await expect(scope.run("rows", { table: "Wide", insert: [{ "Column 1": "a" }] }))
    .rejects.toMatchObject({ code: "table_reference_stale" });
});

test("create needs no prior lookup; query by table, cell, and typed fields with exact grouped totals", async () => {
  const { run, read, context, web } = await setup();
  await run("create", initial);
  expect((await context()).names).toEqual([table]);
  await run("rows", { table, insert: [{ City: "Osaka", Cost: "0.1", Unit: "USD", Booked: false }] });
  for (const search of ["expense", "budget", "kyoto"]) {
    expect(await run("catalog", { search })).toMatchObject({ tables: [{ table, rowCount: 3 }] });
  }
  const query = {
    filters: [{ column: "Booked", operator: "eq", value: false }], sort: { column: "Cost", direction: "asc" },
    columns: ["City"], sum: "Cost", group: "Unit", limit: 1,
  };
  const page = await read(query);
  expect(page).toMatchObject({
    total: 2, nextOffset: 1, sums: [{ group: "USD", sum: "12.4", count: 2 }],
    columns: [{ name: "City" }], rows: [{ values: { City: "Osaka" } }],
  });
  expect((await read({ ...query, offset: page.nextOffset })).rows[0].values).toEqual({ City: "Kyoto" });
  const catalog = await web.query({ kind: "catalog" });
  expect(catalog).toMatchObject({ tables: [{ updatedBy: "agent", rowCount: 3 }] });
});

test("read caps oversized requests at ten rows and continues at the first undelivered row", async () => {
  const { run, read } = await setup();
  const rows = Array.from({ length: 23 }, (_, i) => ({ City: String(i) }));
  await run("create", { name: table, columns: [initial.columns[0]], rows });
  const first = await read({ limit: 100 });
  expect(first).toMatchObject({ total: 23, nextOffset: 10 });
  const second = await read({ limit: 11, offset: first.nextOffset });
  expect(second.nextOffset).toBe(20);
  const last = await read({ limit: 100, offset: second.nextOffset });
  expect(last).not.toHaveProperty("nextOffset");
  expect([...first.rows, ...second.rows, ...last.rows].map(row => row.values)).toEqual(rows);
  expect((await read()).rows).toHaveLength(10);
  expect((await read({ limit: 10 })).rows).toHaveLength(10);
  expect((await read({ limit: 3 })).rows).toHaveLength(3);
  await expect(read({ limit: 0 })).rejects.toMatchObject({ code: "invalid_limit" });
});

test("Agent Notes details are read in bounded Unicode pages and replaceable only after a complete current read", async () => {
  const budget = { tokens: 520 };
  const { context, run, web, snapshot, deliver } = await setup(budget);
  const details = '🧭ב"\n'.repeat(2000);
  (await context()).onDelivery(true);
  await run("notes", { notes: "Key facts", details });
  const offered = await context();
  expect(offered).toMatchObject({ notes: "Key facts", hasDetails: true });
  expect(JSON.stringify(offered)).not.toContain("🧭");
  offered.onDelivery(true);
  const denied = { code: "notes_details_incomplete" };
  await expect(run("notes", { details: "" })).rejects.toMatchObject(denied);
  const first = await run("note_details", {}) as { nextOffset: number };
  expect(first.nextOffset).toBeGreaterThan(0);
  await expect(run("notes", { details: "" })).rejects.toMatchObject(denied);
  await expect(run("note_details", { offset: first.nextOffset + 1 })).rejects.toMatchObject({ code: "notes_page_stale" });
  await run("notes", { notes: "" });
  expect(await web.query({ kind: "notes" })).toMatchObject({ notes: "", details });
  await expect(run("note_details", { offset: first.nextOffset })).rejects.toMatchObject({ code: "notes_page_stale" });
  (await context()).onDelivery(true);
  let seen = "";
  let offset: number | undefined = 0;
  do {
    const id = randomUUID();
    const page = await run("note_details", { offset }, id) as { details: string; total: number; nextOffset?: number };
    await deliver(id);
    expect(page.total).toBe(8000);
    expect(estimateTextTokens(JSON.stringify(page))).toBeLessThanOrEqual(budget.tokens);
    seen += page.details;
    offset = page.nextOffset;
    if (offset !== undefined) expect(offset).toBe([...seen].length);
  } while (offset !== undefined);
  expect(seen).toBe(details);
  expect(JSON.stringify(snapshot())).not.toContain("🧭");
  await run("notes", { details: "Short detail" });
  expect(await web.query({ kind: "notes" })).toMatchObject({ notes: "", details: "Short detail" });
  (await context()).onDelivery(true);
  await expect(run("notes", { details: "Another" })).rejects.toMatchObject(denied);
});

test("a concurrent note update, revoked access, bad offset or insufficient space cannot authorize an edit", async () => {
  const { context, run, web, deliver } = await setup({ tokens: 80 });
  await web.change({ kind: "notes", requestId: "human", expectedRevision: 0, details: "detail" });
  (await context()).onDelivery(true);
  await expect(run("note_details", { offset: -1 })).rejects.toMatchObject({ code: "invalid_offset" });
  await expect(run("note_details", { offset: 10 })).rejects.toMatchObject({ code: "invalid_offset" });
  expect(await run("note_details", {}, "read")).toMatchObject({ details: "detail" });
  await deliver("read");
  await web.change({ kind: "notes", requestId: "second", expectedRevision: 1, details: "updated" });
  await expect(run("notes", { details: "stale" })).rejects.toMatchObject({ code: "revision_conflict" });
  (await context()).onDelivery(true);
  await expect(run("notes", { details: "stale" })).rejects.toMatchObject({ code: "notes_details_incomplete" });
  await web.changeAccess({ enabled: false, expectedRevision: 1 });
  await expect(run("note_details", {})).rejects.toMatchObject({ code: "table_access_revoked" });
  const small = await setup({ tokens: 4 });
  await small.web.change({ kind: "notes", requestId: "small", expectedRevision: 0, details: "a" });
  (await small.context()).onDelivery(true);
  await expect(small.run("note_details", {})).rejects.toMatchObject({ code: "notes_page_too_wide" });
  await expect(small.run("notes", { details: "" })).rejects.toMatchObject({ code: "notes_details_incomplete" });
});

test("an undelivered one-page read cannot grant a replacement in a batch or after compaction", async () => {
  const { web, run, deliver, snapshot } = await setup();
  await web.change({ kind: "notes", requestId: "seed", details: "private", expectedRevision: 0 });
  await deliver();
  const denied = { code: "notes_details_incomplete" };
  await Promise.all([
    run("note_details", {}, "page"),
    expect(run("notes", { details: "premature" })).rejects.toMatchObject(denied),
  ]);
  await expect(run("notes", { details: "still unseen" })).rejects.toMatchObject(denied);
  expect(snapshot()).not.toHaveProperty("details");
  await deliver("different-result");
  await expect(run("notes", { details: "only a summary" })).rejects.toMatchObject(denied);
  expect(await web.query({ kind: "notes" })).toMatchObject({ details: "private", revision: 1 });
});

test("approval restores only delivered progress and the last page still needs delivery", async () => {
  const f = await setup({ tokens: 16_000 });
  const details = "x".repeat(8000);
  await f.web.change({ kind: "notes", requestId: "seed", details, expectedRevision: 0 });
  await f.deliver();
  const first = await f.run("note_details", {}, "first") as { nextOffset: number };
  expect(first.nextOffset).toBeGreaterThan(0);
  await f.deliver("first");
  const snapshot = f.snapshot() as Record<string, unknown>;
  expect(snapshot.details).toEqual({ revision: 1, nextOffset: first.nextOffset });
  expect(JSON.stringify(snapshot)).not.toContain("xxxx");
  for (const bad of [{ revision: 1 }, { revision: 1, nextOffset: -1 }, { revision: 1, nextOffset: 8000 }]) {
    expect(() => f.open({ ...snapshot, details: bad })).toThrow();
  }
  const resumed = f.open(snapshot);
  await resumed.deliver();
  const last = await resumed.run("note_details", { offset: first.nextOffset }, "last");
  expect(last).not.toHaveProperty("nextOffset");
  await expect(resumed.run("notes", { details: "premature" })).rejects.toMatchObject({ code: "notes_details_incomplete" });
  await resumed.deliver("last");
  const complete = f.open(resumed.snapshot());
  await expect(complete.run("notes", { details: "" })).rejects.toMatchObject({ code: "notes_not_in_context" });
  await complete.deliver();
  await complete.run("notes", { details: "updated" });
  expect(await f.web.query({ kind: "notes" })).toMatchObject({ details: "updated", revision: 2 });
});

test("references survive an exact checkpoint only; re-reading never redirects old row references", async () => {
  const { run, read, snapshot, open } = await setup();
  await run("create", initial);
  const [first] = (await read()).rows;
  const checkpoint = snapshot();
  expect(JSON.stringify(checkpoint)).not.toMatch(/Expenses|Travel budget|Tokyo|Kyoto|12\.3|Booked|Cost/);
  const patch = { table, update: [{ row: first.row, values: { Cost: "0", Booked: true } }] };
  const fresh = open();
  await fresh.read({ offset: 1 });
  await expect(fresh.run("rows", patch)).rejects.toMatchObject({ status: 409 });
  const resumed = open(checkpoint);
  await resumed.run("rows", patch);
  const current = await read();
  expect(current.rows[0].values).toMatchObject({ Cost: "0", Booked: true, City: "Kyoto" });
  expect(current.rows[1].values).toMatchObject({ Cost: "14", City: "Tokyo" });
  await expect(run("rows", { table, delete: [first.row] })).rejects.toMatchObject({ status: 409 });
  await expect(run("rows", { table, delete: ["r1"] })).rejects.toMatchObject({ status: 409 });
  await expect(run("rows", { table, update: [{ row: current.rows[0].row, values: { city: "bad" } }] }))
    .rejects.toMatchObject({ code: "unknown_field" });
  await run("rows", { table, delete: [current.rows[0].row] });
  expect((await read()).total).toBe(1);
});

test("a table name cannot authorize an edit without observation or silently retarget a replacement", async () => {
  const { run, open } = await setup();
  await run("create", initial);
  const second = open();
  await second.context();
  await second.run("catalog", {});
  await expect(second.run("delete", { table })).rejects.toMatchObject({ status: 409 });
  await second.read();
  await run("delete", { table });
  await run("create", initial);
  await expect(second.run("delete", { table })).rejects.toMatchObject({ status: 409 });
  await expect(second.run("rows", { table, insert: [{ City: "Paris" }] })).rejects.toMatchObject({ status: 409 });
  expect((await second.read()).total).toBe(2);
});

test("replay after rename and deletion resolves the exact original invocation before looking up old bindings", async () => {
  const { run, read, open, trash } = await setup();
  await run("create", initial);
  const rename = { table, name: "Rates", columns: [{ column: "City", name: "Area" }, { name: "Note", type: "text" }] };
  const receipt = await run("schema", rename, "rename");
  expect(await open().run("schema", { columns: rename.columns, name: "Rates", table }, "rename")).toEqual(receipt);
  await expect(open().run("schema", { ...rename, name: "Other" }, "rename"))
    .rejects.toMatchObject({ code: "request_conflict" });
  const changed = await read({ table: "Rates" });
  expect(changed.rows[0].values).toEqual({ Area: "Kyoto", Cost: "12.3", Booked: false, Unit: "USD", Note: null });
  const remove = { table: "Rates" };
  const deleted = await run("delete", remove, "remove");
  expect(await open().run("delete", remove, "remove")).toEqual(deleted);
  const [item] = await trash();
  await expect(run("purge", { item: item.item })).rejects.toMatchObject({ code: "unknown_table_operation" });
  const restored = await run("restore", { item: item.item }, "restore");
  expect(await open().run("restore", { item: item.item }, "restore")).toEqual(restored);
  expect((await read({ table: "Rates" })).total).toBe(2);
});

test("an edit to another row is independent but stale whole-table edits and stale schema bindings fail", async () => {
  const { run, read, open } = await setup();
  await run("create", initial);
  const [first] = (await read()).rows;
  const other = open();
  const [, second] = (await other.read()).rows;
  await other.run("rows", { table, update: [{ row: second.row, values: { Booked: false } }] });
  await expect(run("delete", { table })).rejects.toMatchObject({ status: 409 });
  await run("rows", { table, update: [{ row: first.row, values: { Cost: null } }] });
  await other.read();
  await other.run("schema", { table, drop: ["Unit"], order: ["Booked", "City", "Cost"] });
  await expect(run("rows", { table, insert: [{ City: "Third" }] })).rejects.toMatchObject({ status: 409 });
  expect((await read()).rows.map(row => row.values)).toEqual([
    { City: "Kyoto", Booked: false, Cost: null }, { City: "Tokyo", Booked: false, Cost: "14" },
  ]);
});

test("token-limited pages give references only for the rows delivered, with no skipped offsets", async () => {
  const budget = { tokens: 4096 };
  const { run, read, snapshot } = await setup(budget);
  const rows = Array.from({ length: 5 }, (_, i) => ({ City: i + "漢".repeat(1500) }));
  await run("create", { name: table, columns: [initial.columns[0]], rows });
  const seen = [];
  for (const [offset, values] of rows.entries()) {
    const page = await read({ offset });
    expect(estimateTextTokens(JSON.stringify(page))).toBeLessThanOrEqual(budget.tokens);
    expect(page.rows).toMatchObject([{ values }]);
    expect(page.nextOffset).toBe(offset + 1 < rows.length ? offset + 1 : undefined);
    seen.push({ ref: page.rows[0].row });
    expect(snapshot()).toMatchObject({ rows: seen });
  }
});

test("a single cell under the character cap still requires every token-limited chunk before editing", async () => {
  const budget = { tokens: 900, tokenEstimation: { nonAsciiBytesPerToken: 1 } };
  const { run, read, open, snapshot } = await setup(budget);
  const value = "漢字🗒".repeat(300);
  await run("create", { name: table, columns: [initial.columns[0]], rows: [{ City: value }] });
  let page = await read();
  const first = page.rows[0].row;
  expect(page.rows[0].nextStart?.City).toBeGreaterThan(0);
  const resumed = open(snapshot());
  const edit = (row: string) => resumed.run("rows", { table, update: [{ row, values: { City: "Updated" } }] });
  let actual = "";
  for (;;) {
    expect(estimateTextTokens(JSON.stringify(page), budget.tokenEstimation)).toBeLessThanOrEqual(budget.tokens);
    const { row, values, nextStart } = page.rows[0];
    expect(String(values.City).length).toBeGreaterThan(0);
    actual += values.City;
    if (!nextStart) break;
    expect(nextStart.City).toBe(actual.length);
    await expect(edit(row)).rejects.toMatchObject({ code: "table_cell_incomplete" });
    page = await resumed.read({ row, columns: ["City"], start: nextStart.City });
  }
  expect(actual).toBe(value);
  await expect(edit(first)).rejects.toMatchObject({ code: "table_cell_incomplete" });
  await edit(page.rows[0].row);
  expect((await read()).rows[0].values.City).toBe("Updated");
});

test("catalog and Trash pagination measure complete entries before granting restore references", async () => {
  const { run, snapshot } = await setup({ tokens: 350 });
  const names = ["1", "2", "3"].map(suffix => "א".repeat(100) + suffix);
  for (const name of names) await run("create", { ...initial, name, description: "ב".repeat(100) });
  const catalog = await run("catalog", {});
  expect(catalog).toMatchObject({ total: 3, nextOffset: 1 });
  expect(estimateTextTokens(JSON.stringify(catalog))).toBeLessThanOrEqual(350);
  for (const name of names) await run("delete", { table: name });
  const trash = await run("trash", {}) as { items: { item: string }[] };
  expect(trash).toMatchObject({ total: 3, nextOffset: 1 });
  expect(estimateTextTokens(JSON.stringify(trash))).toBeLessThanOrEqual(350);
  expect(snapshot()).toMatchObject({ trash: [{ ref: trash.items[0].item }] });
});

test("an oversized header cannot authorize a table change even with no rows", async () => {
  const { run, open } = await setup({ tokens: 10 });
  await run("create", { ...initial, rows: [] });
  const fresh = open();
  await expect(fresh.read()).rejects.toMatchObject({ code: "table_row_too_wide" });
  expect(fresh.snapshot()).toMatchObject({ tables: [], rows: [] });
});

test("truncated text has an exact continuation and a changed row cannot supply the remainder", async () => {
  const { run, read, open } = await setup();
  const long = "Data ".repeat(1000);
  await run("create", { ...initial, rows: [{ City: long }] });
  const page = await read();
  const first = page.rows[0];
  expect(JSON.stringify(page).length).toBeLessThanOrEqual(8_000);
  expect(first.nextStart?.City).toBe(String(first.values.City).length);
  const next = { row: first.row, columns: ["City"], start: first.nextStart!.City };
  const rest = (await read(next)).rows[0];
  expect(rest.values.City).toBe(long.slice(next.start, rest.nextStart!.City));
  const other = open();
  const id = (await other.read()).rows[0].row;
  await other.run("rows", { table, update: [{ row: id, values: { Cost: "1" } }] });
  await expect(read(next)).rejects.toMatchObject({ status: 409 });
});

test("an update can replace only cells fully shown on that row reference", async () => {
  const { run, read } = await setup();
  const long = "Details ".repeat(600);
  await run("create", { ...initial, rows: [{ City: long, Booked: true }] });
  const [{ row, nextStart }] = (await read({ columns: ["City", "Cost"] })).rows;
  const replace = (values: Fields) => run("rows", { table, update: [{ row, values }] });
  expect(nextStart?.City).toBeGreaterThan(0);
  await expect(replace({ City: null, Cost: 10 })).rejects.toMatchObject({ code: "table_cell_incomplete" });
  await expect(replace({ Booked: false })).rejects.toMatchObject({ code: "table_cell_incomplete" });
  expect((await read()).rows[0].values).toMatchObject({ Cost: null, Booked: true });
  await replace({ Cost: 8 });
  expect((await read()).rows[0].values).toMatchObject({ Cost: "8", Booked: true });
});

test("only the exact chain of long-cell chunks authorizes replacement, including across resume", async () => {
  const { run, read, open, snapshot } = await setup();
  const long = "Private note 🗒".repeat(410);
  await run("create", { ...initial, rows: [{ City: long }] });
  const [first] = (await read()).rows;
  const columns = ["City"];
  const start = first.nextStart!.City;
  const [other] = (await read({ row: first.row, columns: ["Booked"] })).rows;
  const edit = (row: string) => ({ table, update: [{ row, values: { City: "Updated" } }] });
  await expect(run("rows", edit(other.row))).rejects.toMatchObject({ code: "table_cell_incomplete" });
  await expect(read({ row: other.row, columns, start })).rejects.toMatchObject({ code: "table_cell_incomplete" });
  await expect(read({ row: first.row, columns, start: start + 1 })).rejects.toMatchObject({ code: "table_cell_incomplete" });
  const [second] = (await read({ row: first.row, columns, start })).rows;
  const checkpoint = snapshot();
  expect(JSON.stringify(checkpoint)).not.toContain("Private note");
  const resumed = open(checkpoint);
  let part = second;
  let actual = String(first.values.City) + String(second.values.City);
  while (part.nextStart?.City) {
    await expect(resumed.run("rows", edit(part.row))).rejects.toMatchObject({ code: "table_cell_incomplete" });
    [part] = (await resumed.read({ row: part.row, columns, start: part.nextStart.City })).rows;
    actual += part.values.City;
  }
  expect(actual).toBe(long);
  await expect(resumed.run("rows", edit(first.row))).rejects.toMatchObject({ code: "table_cell_incomplete" });
  await resumed.run("rows", edit(part.row));
  expect((await read()).rows[0].values.City).toBe("Updated");
});

test("choice pages expose all options for edits without silently skipping ambiguous selectors", async () => {
  const { run, read } = await setup();
  const options = ["USD", "JPY", "EUR", "GBP", "CHF", "CNY", "AUD"];
  await run("create", { ...initial, columns: [...initial.columns.slice(0, 3), { name: "Unit", type: "choice", options }] });
  const columns = ["Unit"];
  expect(await read({ columns })).toMatchObject({ columns: [{ options: options.slice(0, 5), nextOptionOffset: 5 }] });
  const next = await read({ columns, optionOffset: 5 });
  expect(next).toMatchObject({ columns: [{ options: options.slice(5) }] });
  expect(next).not.toHaveProperty("columns.0.nextOptionOffset");
  await expect(read({ optionOffset: 5 })).rejects.toMatchObject({ code: "invalid_offset" });
  await expect(read({ columns, optionOffset: options.length })).rejects.toMatchObject({ code: "invalid_offset" });
  await run("rows", { table, update: [{ row: next.rows[0].row, values: { Unit: "AUD" } }] });
  expect((await read()).rows[0].values.Unit).toBe("AUD");
});

test("wide tables and repeated reads bound returned pages and reference state", async () => {
  const { run, read, snapshot, open } = await setup();
  const columns = Array.from({ length: 24 }, (_, i) => ({ name: '"'.repeat(115) + i, type: "text" }));
  const values = Object.fromEntries(columns.map(c => [c.name, "🗒".repeat(120)]));
  await run("create", { name: table, columns, rows: [values, values, values] });
  const page = await read();
  expect(JSON.stringify(page).length).toBeLessThanOrEqual(8000);
  expect(page.nextColumnOffset).toBeGreaterThan(0);
  expect(page.nextOffset).toBeGreaterThan(0);
  const following = await read({ columnOffset: page.nextColumnOffset });
  expect(Object.keys(following.rows[0].values)[0]).toBe(columns[page.nextColumnOffset!].name);
  await run("rows", { table, insert: Array.from({ length: 101 }, () => ({})) });
  let offset: number | undefined = 3;
  while (offset !== undefined) {
    offset = (await read({ offset, columns: [columns[0].name] })).nextOffset;
  }
  const checkpoint = snapshot();
  expect(JSON.stringify(checkpoint)).not.toContain("🗒");
  const resumed = open(checkpoint);
  await expect(resumed.run("rows", { table, delete: [page.rows[0].row] })).rejects.toMatchObject({ status: 409 });
});

test("whole calls reject unrecognized fields, invalid selectors, and revoked access including retries", async () => {
  const { run, read, web } = await setup();
  await run("create", initial, "create");
  await expect(read({ filter: [] })).rejects.toMatchObject({ code: "unknown_field" });
  await expect(read({ columns: ["Missing"] })).rejects.toMatchObject({ code: "unknown_column" });
  await expect(run("rows", { table, insert: [{}], where: [] })).rejects.toMatchObject({ code: "unknown_field" });
  await expect(run("schema", { table, order: ["City", "Cost", "Booked", "Booked"] })).rejects.toThrow();
  expect((await read()).total).toBe(2);
  await web.changeAccess({ enabled: false, expectedRevision: 1 });
  await expect(run("create", initial, "create")).rejects.toMatchObject({ status: 403 });
  await expect(read()).rejects.toMatchObject({ status: 403 });
});
