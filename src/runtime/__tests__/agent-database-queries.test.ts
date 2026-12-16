import { describe, expect, it } from "vitest";
import { TableError, type Row, type Table, type Values } from "../../agent-database/contracts.js";
import { compareDecimals, parseDecimal, sumDecimals } from "../../agent-database/decimal.js";
import { queryTables } from "../../agent-database/queries.js";

const instant = "2026-12-13T12:00:00.000Z";
const stamp = { createdAt: instant, updatedAt: instant, updatedBy: "user", revision: 1 } as const;

function row(id: string, values: Values): Row {
  return { ...stamp, id, values };
}

function expenses(): Table {
  return {
    ...stamp, id: "costs", name: "Rates", description: "Estimates", schemaRevision: 1,
    columns: [
      { id: "city", type: "text", name: "City" },
      { id: "day", type: "date", name: "Date" },
      { id: "amount", type: "number", name: "Amount" },
      { id: "unit", type: "choice", name: "Currency", options: ["USD", "JPY"] },
      { id: "paid", type: "boolean", name: "Paid" },
      { id: "private", type: "text", name: "Hidden", deletedAt: instant },
    ],
    rows: [
      row("one", { city: "Osaka", amount: "0.1", day: "2027-04-03", unit: "USD", paid: false, private: "hidden" }),
      row("two", { city: "Kyoto", amount: "0.2", day: "2027-04-04", unit: "USD", paid: true }),
      row("three", { city: "Tokyo", amount: "0", day: "2027-04-05", unit: "JPY", paid: false }),
      row("four", { city: "ירושלים", amount: null, day: "2027-04-06", unit: "JPY" }),
      { ...row("five", { city: "hidden", amount: "800", unit: "USD" }), deletedAt: instant },
    ],
  };
}

function rows(params: Record<string, unknown> = {}, table = expenses()) {
  const result = queryTables([table], { kind: "rows", tableId: table.id, ...params });
  if (!("rows" in result)) throw new Error("Expected a row page");
  return result;
}

function catalog(search?: string) {
  const hidden = { ...expenses(), id: "old", name: "Hidden", deletedAt: instant };
  const result = queryTables([expenses(), hidden], { kind: "catalog", search });
  if (!("tables" in result)) throw new Error("Expected a table list");
  return result;
}

describe("exact decimal cells", () => {
  it("normalizes signed zero and leading and trailing zeros without losing decimal places", () => {
    expect(["+000.3000", "-0.000", "1.", "-.05", "007"].map(parseDecimal))
      .toEqual(["0.3", "0", "1", "-0.05", "7"]);
    expect(compareDecimals("-1.25", "-1.205")).toBeLessThan(0);
    expect(compareDecimals("1", "1.00")).toBe(0);
    expect(compareDecimals("9007199254740993", "9007199254740992")).toBeGreaterThan(0);
    expect(sumDecimals(["9007199254740993.123", "-9007199254740993", "-.12"])).toBe("0.003");
    expect(sumDecimals([".01", "-1", "0.1"])).toBe("-0.89");
    expect(sumDecimals([".2", ".8"])).toBe("1");
    expect(sumDecimals([".02", "-0.02"])).toBe("0");
    expect(sumDecimals([])).toBe("0");
  });

  it("bounds input size, not the exact total", () => {
    const nines = "9".repeat(256);
    expect(sumDecimals([nines, "1"])).toBe("1" + "0".repeat(256));
    const fraction = parseDecimal("-." + nines);
    expect(fraction).toBe("-0." + nines);
    expect(parseDecimal(fraction)).toBe(fraction);
    expect(sumDecimals([fraction, "1"])).toBe("0." + "0".repeat(255) + "1");
    expect(() => parseDecimal(fraction + "0")).toThrow(TableError);
    for (const raw of ["", "1.2.3", "1e20", "-", ".", "NaN", " +1", "1,2", nines + "0"]) {
      expect(() => parseDecimal(raw)).toThrow(TableError);
    }
  });
});

describe("table queries", () => {
  it("finds text in metadata or individual cells without leaking deleted data", () => {
    expect(catalog("Hidden")).toEqual({ tables: [], matches: [], matchCounts: {} });
    expect(catalog("rates").tables.map(t => t.id)).toEqual(["costs"]);
    expect(catalog("ESTIMATE").tables[0].rowCount).toBe(4);
    expect(catalog("osaka").matches).toEqual([{ tableId: "costs", rowId: "one", columnId: "city", excerpt: "Osaka" }]);
    expect(catalog("ירושלים").matches.map(match => match.rowId)).toEqual(["four"]);
    expect(rows({ search: "hidden" }).total).toBe(0);
    expect(JSON.stringify(rows())).not.toMatch(/private|hidden|deletedAt/i);
  });

  it("bounds previews per table while preserving counts and every row for follow-up queries", () => {
    const table = expenses();
    table.rows = Array.from({ length: 1001 }, (_, index) => row("r" + index, { city: "Tokyo" }));
    table.rows[0].values.unit = "JPY";
    const second = { ...table, id: "second", rows: [row("one", { city: "Kyoto" })] };
    const result = queryTables([table, second], { kind: "catalog", search: "y" });
    if (!("matches" in result)) throw new Error("Expected search results");
    expect(result.matchCounts).toEqual({ costs: 1002, second: 1 });
    expect(result.matches.map(match => match.rowId)).toEqual(["r0", "r0", "r1", "r2", "r3", "one"]);
    const lastPage = rows({ search: "y", offset: 1000 }, table);
    expect(lastPage.total).toEqual(1001);
    expect(lastPage.rows.map(r => r.id)).toEqual(["r1000"]);
  });

  it("pages after matching and sums across the entire result, independent of projection", () => {
    const result = rows({
      columnIds: ["city"], offset: 1, limit: 1, sort: { columnId: "amount", direction: "desc" },
      sumColumnId: "amount", groupColumnId: "unit",
    });
    expect(result.total).toBe(4);
    expect(result.rows.map(value => value.values)).toEqual([{ city: "Osaka" }]);
    expect(result.sums).toEqual([
      { group: "USD", sum: "0.3", count: 2 }, { group: "JPY", sum: "0", count: 1 },
    ]);
    expect(rows({ offset: 10, sumColumnId: "amount" })).toMatchObject({
      total: 4, rows: [], sums: [{ group: null, sum: "0.3", count: 3 }],
    });
  });

  it("matches all filters together and distinguishes zero, false and empty", () => {
    const day = { columnId: "day", operator: "gte", value: "2027-04-04" };
    const max = { columnId: "amount", operator: "lte", value: "0.20" };
    const city = { columnId: "city", operator: "contains", value: "yo" };
    const usd = { columnId: "unit", operator: "eq", value: "USD" };
    const result = rows({ filters: [day, max, city, usd], sumColumnId: "amount" });
    expect(result).toMatchObject({ total: 1, rows: [{ id: "two" }], sums: [{ sum: "0.2" }] });
    const unpaid = { columnId: "paid", operator: "eq", value: false };
    const zero = { columnId: "amount", operator: "eq", value: "-0.00" };
    expect(rows({ filters: [unpaid, zero] }).rows.map(r => r.id)).toEqual(["three"]);
    for (const columnId of ["amount", "paid"]) {
      expect(rows({ filters: [{ columnId, operator: "empty" }] }).rows.map(r => r.id)).toEqual(["four"]);
    }
  });

  it("sorts amounts numerically, keeps ties stable and does not mutate stored rows or choices", () => {
    const table = expenses();
    table.rows = [row("a", { amount: "10" }), row("b", {}), row("c", { amount: "2" }), row("d", { amount: "2" })];
    const initial = structuredClone(table);
    const result = rows({ sort: { columnId: "amount", direction: "asc" } }, table);
    expect(result.rows.map(r => r.id)).toEqual(["c", "d", "a", "b"]);
    result.rows[0].values.amount = "9";
    result.table.columns[3].options?.push("EUR");
    expect(table).toEqual(initial);
  });

  it("resolves an exact row only within the live table and retains full long text on read", () => {
    const table = expenses();
    const value = "長".repeat(5_000) + "needle" + "い".repeat(5_000);
    table.rows.push(row("long", { city: value }));
    const result = queryTables([table], { kind: "catalog", search: "NEEDLE" });
    if (!("matches" in result)) throw new Error("Expected search results");
    expect(result.matches[0].excerpt).toContain("needle");
    expect(result.matches[0].excerpt.length).toBeLessThan(200);
    expect(rows({ rowId: result.matches[0].rowId }, table).rows[0].values.city).toBe(value);
    expect(() => rows({ rowId: "five" })).toThrow(TableError);
    expect(() => rows({ rowId: "long" })).toThrow(TableError);
    expect(() => rows({}, { ...table, deletedAt: instant })).toThrow(TableError);
  });

  it("rejects invalid or misspelled restrictions even on empty tables", () => {
    const table = { ...expenses(), rows: [] };
    const restrictions = [
      { kind: "catalog" }, { columnId: "city" }, { columnIds: ["city", "city"] }, { columnIds: ["private"] },
      { limit: 201 }, { offset: -1 }, { offset: null }, { sort: { columnId: "city", direction: "descending" } },
      { sort: { columnId: "private", direction: "asc" } }, { sort: { columnId: "city", direction: "asc", extra: true } },
      { groupColumnId: "city" }, { sumColumnId: "city" }, { sumColumnId: "amount", groupColumnId: "hidden" },
      { filter: [] }, { filters: null }, { filters: [{ columnId: "paid", operator: "eq", value: "false" }] },
      { filters: [{ columnId: "paid", operator: "empty", value: true }] },
      { filters: [{ columnId: "city", operator: "contains", value: "" }] },
      { filters: [{ columnId: "amount", operator: "gte", value: null }] },
      { filters: [{ columnId: "day", operator: "gte", value: "2027-02-29" }] },
      { filters: [{ columnId: "city", operator: "gte", value: "abc" }] },
      { filters: [{ columnId: "paid", operator: "equals", value: true }] },
      { filters: [{ columnId: "paid", operator: "eq", field: false }] },
    ];
    for (const restriction of restrictions) expect(() => rows(restriction, table)).toThrow(TableError);
  });
});
