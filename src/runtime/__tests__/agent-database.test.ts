import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { createFileStore } from "../../agent-database/file-store.js";
import { createTableService } from "../../agent-database/service.js";
import type { Fields, RowView, TableView, TrashItem } from "../../agent-database/contracts.js";
import { withFileLock } from "../adapters/long-term-memory/file-lock.js";

const trip = {
  kind: "create", name: "Hotels", description: "Japan",
  columns: [
    { name: "City", type: "text" }, { name: "USD", type: "number" },
    { name: "Booked", type: "boolean" }, { name: "Date", type: "date" },
    { name: "Plan", type: "choice", options: ["Flexible", "Fixed"] },
  ],
  rows: [
    { City: "Tokyo", USD: "820", Booked: true, Date: "2027-02-28", Plan: "Fixed" },
    { City: "Kyoto", USD: "460", Booked: false },
    { City: "Osaka", USD: "450", Booked: false },
  ],
};

async function setup() {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "tables-test-"));
  onTestFinished(() => rm(runtimeDirectory, { recursive: true, force: true }));
  let clock = Date.parse("2026-01-01T12:00:00Z");
  const open = (environmentId = "one") =>
    createTableService(createFileStore({ runtimeDirectory, environmentId, withLock: withFileLock }), () => clock);
  const db = open();
  const change = (input: Fields) => db.change({ requestId: randomUUID(), ...input });
  const { tableId } = await change(trip);
  const read = async (options: Fields = {}, owner = db) => {
    const page = await owner.query({ kind: "rows", tableId, ...options });
    if (!("rows" in page)) throw new Error("Expected a page of rows");
    return page;
  };
  const trash = async () => {
    const result = await db.query({ kind: "trash" });
    if (!("items" in result)) throw new Error("Expected Trash");
    return result.items;
  };
  const file = async () => {
    const dir = join(runtimeDirectory, "agent-database");
    return join(dir, (await readdir(dir)).find(name => name.endsWith(".json"))!);
  };
  return { db, open, change, read, tableId, trash, file, runtimeDirectory, days: (n: number) => { clock += n * 86_400_000; } };
}

function batch(table: TableView, ...actions: Fields[]) {
  return { kind: "rows", tableId: table.id, schemaRevision: table.schemaRevision, actions };
}

function patch(row: RowView, values: Fields) {
  return { kind: "update", id: row.id, revision: row.revision, values };
}

function schema(table: TableView) {
  return { kind: "schema", tableId: table.id, expectedRevision: table.revision,
    name: table.name, description: table.description, columns: table.columns };
}

function trashAction(item: TrashItem, kind = "restore") {
  return { kind, tableId: item.tableId, target: item.kind, id: item.id, deletedAt: item.deletedAt };
}

test("a second owner edits Osaka while another updates Kyoto, totals survive restart", async () => {
  const { open, read, change } = await setup();
  const { table, rows } = await read();
  const [, price, booked] = table.columns;
  const kyoto = batch(table, patch(rows[1], { [price.id]: "430", [booked.id]: true }));
  const osaka = batch(table, patch(rows[2], { [price.id]: "420" }));
  await Promise.all([change(kyoto), open().change({ ...osaka, requestId: randomUUID() })]);
  const latest = await read({ sumColumnId: price.id }, open());
  expect(latest.sums[0]).toEqual({ group: null, count: 3, sum: "1670" });
  expect(latest.rows[2].values[booked.id]).toBe(false);
  const bookedPage = await read({ filters: [{ columnId: booked.id, operator: "eq", value: true }], sumColumnId: price.id });
  expect(bookedPage.sums[0].sum).toBe("1250");
  await expect(change(kyoto)).rejects.toMatchObject({ status: 409 });
  expect((await open("two").query({ kind: "catalog" }))).toMatchObject({ tables: [] });
});

test("retry is durable and scoped to the exact request even when the row was subsequently removed", async () => {
  const { db, read, open, change, trash } = await setup();
  const { table } = await read();
  const values = { [table.columns[0].id]: "Kyoto" };
  const insert = { requestId: randomUUID(), ...batch(table, { kind: "insert", values }) };
  const receipt = await db.change(insert);
  expect(await open().change(insert)).toEqual(receipt);
  await expect(db.change({ ...insert, actions: [] })).rejects.toMatchObject({ code: "request_conflict" });
  const { rows } = await read();
  expect(rows).toHaveLength(4);
  await change(batch(table, { kind: "delete", id: rows[3].id, revision: rows[3].revision }));
  await change(trashAction((await trash())[0], "purge"));
  expect(await open().change(insert)).toEqual(receipt);
  expect((await read()).rows).toHaveLength(3);
});

test("failure identifies the precise change and field, never commits an earlier row, never broadens a target", async () => {
  const { read, change, file } = await setup();
  const before = await readFile(await file());
  const { table, rows } = await read();
  const [city, price, , date, plan] = table.columns;
  const first = patch(rows[0], { [city.id]: "Changed" });
  const bad = patch(rows[1], { [date.id]: "2027-02-29" });
  await expect(change(batch(table, first, bad))).rejects.toThrow(/Change 2.*Date/);
  await expect(change(batch(table, first, bad))).rejects.toMatchObject({ cell: { index: 1, column: date.id } });
  for (const invalid of [
    patch(rows[1], { [price.id]: "NaN" }), patch(rows[1], { [plan.id]: "Other" }),
    patch(rows[1], { wrongColumn: "wrong" }), { ...first, id: "unknown" },
    { kind: "delete", id: rows[0].id }, { kind: "delete", filters: [] },
  ]) await expect(change(batch(table, invalid))).rejects.toThrow();
  await expect(change(batch(table, first, first))).rejects.toMatchObject({ code: "repeated_row" });
  expect(await readFile(await file())).toEqual(before);
  const clear = patch(rows[0], { [city.id]: null, [price.id]: "0" });
  await change(batch(table, clear));
  expect((await read()).rows[0].values).toMatchObject({ [city.id]: null, [price.id]: "0", [plan.id]: "Fixed" });
});

test("schema edits retain stable identities and prohibit lossy type or choice changes", async () => {
  const { change, read, tableId } = await setup();
  const { table, rows } = await read();
  const [city, price, booked, date, plan] = table.columns;
  await expect(change({ ...schema(table), columns: [{ ...city, type: "number" }] })).rejects.toThrow();
  await expect(change({ ...schema(table), columns: [{ ...plan, options: ["Flexible"] }] })).rejects.toThrow();
  expect((await read()).table).toEqual(table);
  await change({ ...schema(table), name: "Lodging", columns: [price, { ...city, name: "Destination" },
    booked, date, plan, { name: "Tag", type: "text" }] });
  const updated = await read();
  expect(updated.table.id).toBe(tableId);
  expect(updated.table.columns[1].id).toBe(city.id);
  expect(updated.rows[0].values[city.id]).toBe("Tokyo");
  await expect(change(batch(table, patch(rows[0], { [city.id]: "new" })))).rejects.toMatchObject({ status: 409 });
  await expect(change({ ...trip, name: " LODGING " })).rejects.toMatchObject({ code: "duplicate_name" });
});

test("deleted columns and rows disappear from search and restore without exposing or losing hidden values", async () => {
  const { change, read, db, trash, file } = await setup();
  const { table, rows } = await read();
  const [city, ...rest] = table.columns;
  await change({ ...schema(table), columns: rest });
  expect(await db.query({ kind: "catalog", search: "Tokyo" })).toMatchObject({ matches: [] });
  expect((await read()).rows[0].values).not.toHaveProperty(city.id);
  const [column] = await trash();
  await change(trashAction(column));
  const restored = await read();
  expect(restored.rows[0].values[city.id]).toBe("Tokyo");
  const remove = (row: RowView) => change(batch(restored.table, { kind: "delete", id: row.id, revision: row.revision }));
  await remove(rows[0]);
  const [deleted] = await trash();
  expect((await read()).total).toBe(2);
  await change(trashAction(deleted));
  await remove((await read()).rows[0]);
  await expect(change(trashAction(deleted, "purge"))).rejects.toMatchObject({ status: 409 });
  await change(trashAction((await trash())[0], "purge"));
  expect(await readFile(await file(), "utf8")).not.toContain("Tokyo");
});

test("restoring a table never overwrites a replacement, expired content is removed on next access", async () => {
  const { read, change, tableId, trash, days, file } = await setup();
  await change({ kind: "deleteTable", tableId, expectedRevision: 1 });
  const [item] = await trash();
  expect((await change({ ...trip, rows: [] })).tableId).not.toBe(tableId);
  await expect(change(trashAction(item))).rejects.toMatchObject({ code: "duplicate_name" });
  days(31);
  expect(await trash()).toEqual([]);
  await expect(read()).rejects.toMatchObject({ status: 404 });
  expect(await readFile(await file(), "utf8")).not.toContain("Osaka");
});

test("an unreadable or unknown storage version cannot be overwritten even by creation", async () => {
  const { change, file } = await setup();
  const path = await file();
  const damaged = await readFile(path);
  damaged[damaged.indexOf("Tokyo")] = 0xff;
  await writeFile(path, damaged);
  await expect(change({ ...trip, name: "Another" })).rejects.toMatchObject({ code: "storage_invalid" });
  expect(await readFile(path)).toEqual(damaged);
  for (const raw of ["{", '{"version":2,"tables":[],"receipts":[]}', '{"version":1,"tables":[{}],"receipts":[]}']) {
    await writeFile(path, raw);
    await expect(change(trip)).rejects.toMatchObject({ code: "storage_invalid" });
    expect(await readFile(path, "utf8")).toBe(raw);
  }
});

test("a full database still allows deletion and purge before the next ordinary write", async () => {
  const { runtimeDirectory, file, tableId, trash } = await setup();
  const size = (await readFile(await file())).length;
  const db = createTableService(createFileStore({
    runtimeDirectory, environmentId: "one", withLock: withFileLock,
  }, size + 256 * 1024));
  const next = { kind: "create", name: "Notes", columns: [{ name: "Title", type: "text" }], requestId: randomUUID() };
  await expect(db.change(next)).rejects.toMatchObject({ code: "storage_limit" });
  await db.change({ kind: "deleteTable", tableId, expectedRevision: 1, requestId: randomUUID() });
  await db.change({ ...trashAction((await trash())[0], "purge"), requestId: randomUUID() });
  await expect(db.change(next)).resolves.toMatchObject({ changed: 1 });
});

test("only dropping columns can spend the cleanup reserve on a schema change", async () => {
  const { runtimeDirectory, file, read, change, trash } = await setup();
  const initial = await read();
  await change(batch(initial.table, patch(initial.rows[0], { [initial.table.columns[0].id]: "x".repeat(3000) })));
  const { table } = await read();
  const before = await readFile(await file());
  const full = createTableService(createFileStore({
    runtimeDirectory, environmentId: "one", withLock: withFileLock,
  }, before.length + 256 * 1024));
  const [, price, booked, date, plan] = table.columns;
  const drop = { ...schema(table), columns: [price, booked, date, plan], requestId: randomUUID() };
  for (const mixed of [
    { name: "Renamed" }, { description: "Changed" }, { columns: [booked, price, date, plan] },
    { columns: [{ ...price, name: "Cost" }, booked, date, plan] },
    { columns: [price, booked, date, { ...plan, options: ["Flexible", "Fixed", "Other"] }] },
    { columns: [price, booked, date, { name: "New", type: "text" }] },
  ]) {
    await expect(full.change({ ...drop, ...mixed })).rejects.toMatchObject({ code: "storage_limit" });
  }
  expect(await readFile(await file())).toEqual(before);
  const receipt = await full.change(drop);
  expect(await full.change(drop)).toEqual(receipt);
  expect(await trash()).toMatchObject([{ kind: "column", id: table.columns[0].id }]);
  await full.change({ ...trashAction((await trash())[0], "purge"), requestId: randomUUID() });
  expect(await trash()).toEqual([]);
  await expect(full.change({ ...schema((await read()).table), name: "Lodging", requestId: randomUUID() }))
    .resolves.toMatchObject({ changed: 1 });
  expect((await read()).rows[0].values[price.id]).toBe("820");
});
