import type { AgentTableAccess } from "../../../agent-database/index.js";
import { TableError, type Column, type Fields, type RowView, type TableView } from "../../../agent-database/contracts.js";
import { fields, label, list } from "../../../agent-database/validation.js";
import { TABLE_READ_PAGE_SIZE, TABLE_SCHEMA_PAGE_CHARS } from "./documentation.js";
import { newReference, staleTable, type TableReferences } from "./references.js";

type ByName = (name: unknown) => Promise<TableView>;
type Catalog = Extract<Awaited<ReturnType<AgentTableAccess["query"]>>, { tables: TableView[] }>;
const length = (item: unknown) => JSON.stringify(item).length;
type Fits = (page: unknown) => boolean;

function offset(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
  throw new TableError("invalid_offset", "Use a nonnegative integer offset.");
}

function paging(total: number, start: number, returned: number) {
  const end = start + returned;
  if (end < total) return { total, nextOffset: end };
  return { total };
}

export function searchCatalog(result: Catalog, rawOffset: unknown, fits: Fits) {
  const start = offset(rawOffset);
  const tables = [];
  const page = (entries: unknown[]) => ({ ...paging(result.tables.length, start, entries.length), tables: entries });
  for (const table of result.tables.slice(start, start + 8)) {
    const matches = result.matches.filter(hit => hit.tableId === table.id).map(hit => hit.excerpt);
    const preview = {
      table: table.name, description: table.description.slice(0, 240), rowCount: table.rowCount,
      ...(table.description.length > 240 ? { descriptionTruncated: true } : {}),
      ...(matches.length ? { hits: result.matchCounts[table.id], preview: matches.slice(0, 3) } : {}),
    };
    if (!fits(page([...tables, preview]))) {
      if (!tables.length) throw new TableError("table_preview_too_wide", "Read the table by name or narrow the search.");
      break;
    }
    tables.push(preview);
  }
  return page(tables);
}

export async function trashPage(database: AgentTableAccess, refs: TableReferences, rawOffset: unknown, fits: Fits) {
  const start = offset(rawOffset);
  const result = await database.query({ kind: "trash" });
  if (!("items" in result)) throw new TableError("trash_unavailable", "Cannot read Trash.");
  const items = [];
  const page = (entries: unknown[]) => ({ ...paging(result.items.length, start, entries.length), items: entries });
  for (const item of result.items.slice(start, start + 8)) {
    const entry = { item: newReference("d"), kind: item.kind, table: item.tableName, label: item.label, deletedAt: item.deletedAt };
    if (!fits(page([...items, entry]))) {
      if (!items.length) throw new TableError("trash_item_too_wide", "This Trash item exceeds the result budget.");
      break;
    }
    refs.rememberTrash(entry.item, item);
    items.push(entry);
  }
  return page(items);
}

export function namedColumn(table: TableView, raw: unknown) {
  const name = label(raw);
  const column = table.columns.find(c => c.name === name);
  if (!column) throw new TableError("unknown_column", "Use an exact column name from this table.");
  return column;
}

export function typedInput(column: Column, value: unknown) {
  if (column.type === "number" && Number.isSafeInteger(value)) return String(value);
  return value;
}

function selectors(table: TableView, input: Fields) {
  const result: Fields = {};
  if (input.filters !== undefined) {
    result.filters = list(input.filters, "Filters", 0, 128).map(raw => {
      const { column, operator, value } = fields(raw, ["column", "operator", "value"]);
      const selected = namedColumn(table, column);
      return { columnId: selected.id, operator, value: typedInput(selected, value) };
    });
  }
  if (input.sort !== undefined) {
    const { column, direction } = fields(input.sort, ["column", "direction"]);
    result.sort = { columnId: namedColumn(table, column).id, direction };
  }
  if (input.sum !== undefined) result.sumColumnId = namedColumn(table, input.sum).id;
  if (input.group !== undefined) result.groupColumnId = namedColumn(table, input.group).id;
  return result;
}

/** Keep the schema slice small enough for at least one complete set of displayed cell keys. */
function columnPage(table: TableView, input: Fields) {
  const start = offset(input.columnOffset);
  const selected = input.columns === undefined ? table.columns
    : list(input.columns, "Columns", 1, 128).map(name => namedColumn(table, name));
  if (new Set(selected).size !== selected.length) throw new TableError("duplicate_column", "Select each column once.");
  if (start >= selected.length) throw new TableError("invalid_offset", "Select an existing column page.");
  const optionStart = offset(input.optionOffset);
  if (input.optionOffset !== undefined &&
      (selected.length !== 1 || optionStart >= (selected[0]?.options?.length ?? 0))) {
    throw new TableError("invalid_offset", "Select one choice column and an existing option page.");
  }
  const columns = [];
  const ids = [];
  for (const { id, name, type, options } of selected.slice(start)) {
    const end = optionStart + 5;
    const choice = options ? { options: options.slice(optionStart, end),
      ...(end < options.length ? { nextOptionOffset: end } : {}) } : {};
    const entry = { name, type, ...choice };
    // Each name can also appear as a key in both values and nextStart.
    if (length([...columns, entry]) > TABLE_SCHEMA_PAGE_CHARS) break;
    columns.push(entry);
    ids.push(id);
  }
  const next = start + ids.length;
  const page = next < selected.length ? { nextColumnOffset: next } : {};
  return { columns, ids, page };
}

function rowValues(row: RowView, names: string[], ids: string[], start: number, width: number) {
  const values: Fields = Object.create(null);
  const remaining: Record<string, number> = Object.create(null);
  for (const [index, id] of ids.entries()) {
    const name = names[index]!;
    const value = row.values[id];
    if (typeof value !== "string" || (!start && length(value) <= width)) {
      values[name] = value;
      continue;
    }
    let chunk = value.slice(start, start + width - 2);
    while (length(chunk) > width) chunk = chunk.slice(0, Math.floor(chunk.length / 2));
    if (start + chunk.length < value.length) chunk = chunk.replace(/[\uD800-\uDBFF]$/, "");
    if (!chunk && start < value.length) throw new TableError("table_row_too_wide", "Read fewer columns to fit the row.");
    values[name] = chunk;
    const next = start + chunk.length;
    if (next < value.length) remaining[name] = next;
  }
  return { values, ...(Object.keys(remaining).length ? { nextStart: remaining } : {}) };
}

export async function readPage(database: AgentTableAccess, refs: TableReferences, byName: ByName, raw: unknown, fits: Fits) {
  const input = fields(raw, ["table", "search", "columns", "columnOffset", "optionOffset", "filters", "sort", "sum", "group",
    "offset", "limit", "row", "start"]);
  const table = await byName(input.table);
  const from = offset(input.offset);
  const limit = input.limit === undefined ? TABLE_READ_PAGE_SIZE : Math.min(offset(input.limit), TABLE_READ_PAGE_SIZE);
  if (limit < 1) throw new TableError("invalid_limit", "Request at least one row.");
  const { columns, ids, page } = columnPage(table, input);
  const start = offset(input.start);
  if (start && (input.row === undefined || ids.length !== 1)) {
    throw new TableError("invalid_start", "Specify one row and one column.");
  }
  const row = input.row === undefined ? undefined : refs.requireRow(table, input.row, start ? ids : [], start);
  const result = await database.query({ kind: "rows", tableId: table.id, columnIds: ids, search: input.search,
    rowId: row?.id, offset: from, limit, ...selectors(table, input) });
  if (!("rows" in result) || result.table.schemaRevision !== table.schemaRevision) staleTable();
  if (result.table.name !== table.name || row && result.rows[0]?.revision !== row.revision) staleTable();
  const sums = [];
  for (const sum of result.sums) {
    if (length([...sums, sum]) > 900) break;
    sums.push(sum);
  }
  const summary = input.sum === undefined ? {} : { sums, omittedGroups: result.sums.length - sums.length };
  const header = { table: table.name, columns, ...page, ...summary };
  const rows: ({ row: string } & ReturnType<typeof rowValues>)[] = [];
  const output = (entries: unknown[]) => ({ ...header, rows: entries, ...paging(result.total, from, entries.length) });
  const names = columns.map(column => column.name);
  rowLoop: for (const value of result.rows) {
    const ref = newReference("r");
    let width = Math.floor(1_600 / ids.length);
    let cells = rowValues(value, names, ids, start, width);
    // Prefer whole rows. Only shorten a cell when even the first row cannot fit.
    while (!fits(output([...rows, { row: ref, ...cells }]))) {
      if (rows.length) break rowLoop;
      if (width <= 8) throw new TableError("table_row_too_wide", "Read fewer columns to fit the row.");
      width = Math.max(8, Math.floor(width / 2));
      cells = rowValues(value, names, ids, start, width);
    }
    const offsets = Object.fromEntries(ids.map((id, i) => [id, cells.nextStart?.[names[i]!] ?? 0]));
    refs.rememberRow(ref, table, value, offsets);
    rows.push({ row: ref, ...cells });
  }
  if (!rows.length && !fits(output(rows))) throw new TableError("table_row_too_wide", "Read fewer columns to fit the table.");
  refs.rememberTable(result.table);
  return output(rows);
}
