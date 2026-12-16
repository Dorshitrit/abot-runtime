import {
  TableError, type Cell, type Column, type Fields, type Row, type RowView,
  type Table, type TableView,
} from "./contracts.js";
import { compareDecimals, sumDecimals } from "./decimal.js";
import { activeTable } from "./tables.js";
import { cellValue, fields, identifier, list, text } from "./validation.js";

const CELL_PREVIEWS_PER_TABLE = 5;
type ColumnIndex = ReadonlyMap<string, Column>;
type CellMatch = { tableId: string; rowId: string; columnId: string; excerpt: string };
type Subtotal = { group: Cell; sum: string; count: number };
type Predicate = (row: Row) => boolean;

function queryError(message: string) {
  return new TableError("invalid_query", message);
}

function activeColumn(columns: ColumnIndex, raw: unknown): Column {
  const column = columns.get(identifier(raw));
  if (!column) throw new TableError("column_not_found", "Column not found.", 404);
  return column;
}

function tableView(table: Table): TableView {
  const { rows, columns, deletedAt: _, ...metadata } = table;
  return {
    ...metadata,
    columns: structuredClone(columns.filter(column => !column.deletedAt)),
    rowCount: rows.reduce((count, row) => count + Number(!row.deletedAt), 0),
  };
}

function rowView(row: Row, columns: readonly Column[]): RowView {
  const { values, deletedAt: _, ...metadata } = row;
  return {
    ...metadata,
    values: Object.fromEntries(columns.map(({ id }) => [id, values[id] ?? null])),
  };
}

function searchTerm(raw: unknown): string {
  if (raw === undefined) return "";
  return text(raw, "Search", 1024).trim().normalize("NFC").toLowerCase();
}

function cellText(value: Cell | undefined): string {
  return String(value ?? "").normalize("NFC");
}

function matchExcerpt(value: string, index: number): string {
  const start = Math.max(0, index - 40);
  const end = start + 160;
  const excerpt = value.slice(start, end).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
  return (start > 0 ? "…" : "") + excerpt + (end < value.length ? "…" : "");
}

function findCellMatches(view: TableView, rows: readonly Row[], search: string, matches: CellMatch[]) {
  let count = 0;
  for (const row of rows) {
    if (row.deletedAt) continue;
    for (const { id } of view.columns) {
      const value = cellText(row.values[id]);
      const index = value.toLowerCase().indexOf(search);
      if (index < 0) continue;
      if (++count > CELL_PREVIEWS_PER_TABLE) continue;
      matches.push({ tableId: view.id, rowId: row.id, columnId: id, excerpt: matchExcerpt(value, index) });
    }
  }
  return count;
}

function catalog(active: readonly Table[], input: Fields) {
  const { search } = fields(input, ["kind", "search"]);
  const term = searchTerm(search);
  const matches: CellMatch[] = [];
  const matchCounts: Record<string, number> = {};
  const tables: TableView[] = [];
  for (const table of active) {
    const view = tableView(table);
    const count = term ? findCellMatches(view, table.rows, term, matches) : 0;
    if (count) matchCounts[table.id] = count;
    const inMetadata = [table.name, table.description].some(value => cellText(value).toLowerCase().includes(term));
    if (inMetadata || count) tables.push(view);
  }
  return { tables, matches, matchCounts };
}

function selectedColumns(columns: ColumnIndex, raw: unknown) {
  if (raw === undefined) return [...columns.values()];
  const selected = list(raw, "Visible columns", 1, columns.size).map(id => activeColumn(columns, id));
  if (new Set(selected).size !== selected.length) throw queryError("Select each column only once.");
  return selected;
}

function comparePresentValues(column: Column, a: string | boolean, b: string | boolean) {
  if (a === b) return 0;
  if (column.type === "number") return compareDecimals(String(a), String(b));
  return a < b ? -1 : 1;
}

function isEmptyCell(value: Cell | undefined): value is null | undefined | "" {
  return value === undefined || value === null || value === "";
}

function rangePredicate(column: Column, operator: "gte" | "lte", raw: unknown): Predicate {
  if (column.type !== "number" && column.type !== "date") {
    throw queryError("Range filters need a number or date column.");
  }
  const threshold = cellValue(column, raw);
  if (isEmptyCell(threshold)) throw queryError("A range filter needs a value.");
  return row => {
    const actual = row.values[column.id];
    if (isEmptyCell(actual)) return false;
    const comparison = comparePresentValues(column, actual, threshold);
    return operator === "gte" ? comparison >= 0 : comparison <= 0;
  };
}

function containsPredicate(column: Column, raw: unknown): Predicate {
  if (column.type !== "text" && column.type !== "choice") {
    throw queryError("A substring filter needs a text or choice column.");
  }
  const term = searchTerm(raw);
  if (!term) throw queryError("Enter text for the substring filter.");
  return row => cellText(row.values[column.id]).toLowerCase().includes(term);
}

function filterPredicate(columns: ColumnIndex, raw: unknown): Predicate {
  const { columnId, operator, value } = fields(raw, ["columnId", "operator", "value"]);
  const column = activeColumn(columns, columnId);
  if (operator === "empty" && value !== undefined) throw queryError("An empty filter cannot specify a value.");
  if (operator === "empty") return row => isEmptyCell(row.values[column.id]);
  if (operator === "contains") return containsPredicate(column, value);
  if (operator === "gte" || operator === "lte") return rangePredicate(column, operator, value);
  if (operator !== "eq") throw queryError("Unknown filter operator.");
  const target = cellValue(column, value);
  if (target === null) throw queryError("Use the empty filter to find missing values.");
  return row => row.values[column.id] === target;
}

function sortRows(rows: Row[], columns: ColumnIndex, raw: unknown) {
  if (raw === undefined) return;
  const { columnId, direction } = fields(raw, ["columnId", "direction"]);
  const column = activeColumn(columns, columnId);
  if (direction !== "asc" && direction !== "desc") throw queryError("Choose ascending or descending order.");
  const order = direction === "asc" ? 1 : -1;
  rows.sort((a, b) => {
    const left = a.values[column.id];
    const right = b.values[column.id];
    if (isEmptyCell(left)) return isEmptyCell(right) ? 0 : 1;
    if (isEmptyCell(right)) return -1;
    return order * comparePresentValues(column, left, right);
  });
}

function subtotals(rows: readonly Row[], columns: ColumnIndex, input: Fields): Subtotal[] {
  const { sumColumnId, groupColumnId } = input;
  if (groupColumnId !== undefined && sumColumnId === undefined) throw queryError("Select a number column to group totals.");
  if (sumColumnId === undefined) return [];
  const amount = activeColumn(columns, sumColumnId);
  if (amount.type !== "number") throw queryError("Only numeric columns can be summed.");
  const category = groupColumnId === undefined ? undefined : activeColumn(columns, groupColumnId);
  const groups = new Map<Cell, string[]>();
  if (!category) groups.set(null, []);
  for (const row of rows) {
    const key = category ? row.values[category.id] ?? null : null;
    const values = groups.get(key) ?? [];
    const value = row.values[amount.id];
    if (typeof value === "string") values.push(value);
    groups.set(key, values);
  }
  return [...groups].map(([group, values]) => ({ group, sum: sumDecimals(values), count: values.length }));
}

function matchingRows(table: Table, view: TableView, columns: ColumnIndex, input: Fields) {
  const rowId = input.rowId === undefined ? undefined : identifier(input.rowId);
  const term = searchTerm(input.search);
  const raw = input.filters === undefined ? [] : list(input.filters, "Filters", 0, 128);
  const predicates = raw.map(condition => filterPredicate(columns, condition));
  const source = table.rows.filter(row => !row.deletedAt && (!rowId || row.id === rowId));
  if (rowId && !source.length) throw new TableError("row_not_found", "Row not found in this table.", 404);
  if (term) {
    predicates.push(row => view.columns.some(column =>
      cellText(row.values[column.id]).toLowerCase().includes(term)));
  }
  return source.filter(row => predicates.every(matches => matches(row)));
}

function pageNumber(value: unknown, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw queryError("Use a non-negative offset and a page size between 1 and 200.");
  }
  return value;
}

export function queryTables(tables: readonly Table[], raw: unknown) {
  const input = fields(raw, ["kind", "search", "tableId", "rowId", "filters", "sort",
    "offset", "limit", "columnIds", "sumColumnId", "groupColumnId"]);
  if (input.kind === "catalog") return catalog(tables.filter(table => !table.deletedAt), input);
  if (input.kind !== "rows") throw queryError("Unknown table query.");
  const table = activeTable(tables, input.tableId);
  const offset = input.offset === undefined ? 0 : pageNumber(input.offset, 0, Number.MAX_SAFE_INTEGER);
  const limit = input.limit === undefined ? 50 : pageNumber(input.limit, 1, 200);
  const view = tableView(table);
  const columns = new Map(view.columns.map(column => [column.id, column]));
  const selected = selectedColumns(columns, input.columnIds);
  const matches = matchingRows(table, view, columns, input);
  const sums = subtotals(matches, columns, input);
  sortRows(matches, columns, input.sort);
  const rows = matches.slice(offset, offset + limit).map(row => rowView(row, selected));
  return { table: view, rows, total: matches.length, sums };
}
