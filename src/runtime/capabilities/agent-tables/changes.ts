import type { AgentTableAccess } from "../../../agent-database/index.js";
import {
  TableError, type Column, type Fields, type TableView,
} from "../../../agent-database/contracts.js";
import { columnDefinition, fields, label, list } from "../../../agent-database/validation.js";
import { namedColumn, typedInput } from "./read.js";
import type { TableReferences } from "./references.js";

type ByName = (value: unknown) => Promise<TableView>;

function valuesByColumn(columns: Column[], raw: unknown, creating = false) {
  const values = fields(raw, columns.map(column => column.name));
  return Object.fromEntries(columns.filter(column => Object.hasOwn(values, column.name))
    .map(column => [creating ? column.name : column.id, typedInput(column, values[column.name])]));
}

function creation(raw: unknown) {
  const { name, description, columns, rows } = fields(raw, ["name", "description", "columns", "rows"]);
  const schema = list(columns, "Columns", 1, 128).map(item => {
    const input = fields(item, ["name", "type", "options"]);
    return columnDefinition(input, "");
  });
  const initial = rows === undefined ? [] : list(rows, "Rows", 0, 1000);
  return { kind: "create", name, description, columns: schema.map(({ id: _, ...column }) => column),
    rows: initial.map(values => valuesByColumn(schema, values, true)) };
}

function rowActions(table: TableView, input: Fields, refs: TableReferences) {
  const optionalList = (key: string) => input[key] === undefined ? [] : list(input[key], key, 1, 1000);
  const insert = optionalList("insert").map(values => ({
    kind: "insert", values: valuesByColumn(table.columns, values),
  }));
  const update = optionalList("update").map(item => {
    const { row, values } = fields(item, ["row", "values"]);
    const patch = valuesByColumn(table.columns, values);
    return { kind: "update", ...refs.requireRow(table, row, Object.keys(patch)), values: patch };
  });
  const remove = optionalList("delete").map(row => ({ kind: "delete", ...refs.requireRow(table, row) }));
  return { kind: "rows", tableId: table.id, schemaRevision: table.schemaRevision,
    actions: [...insert, ...update, ...remove] };
}

function editColumn(previous: Column, input: Fields) {
  const type = input.type === undefined ? previous.type : input.type;
  const name = input.name === undefined ? previous.name : input.name;
  const options = input.options === undefined && type === "choice" ? previous.options : input.options;
  return columnDefinition({ type, name, options }, previous.id);
}

/** Build the full replacement locally. An omission in the model patch must never remove a column. */
function schemaColumns(table: TableView, input: Fields) {
  const retained = new Map(table.columns.map(column => [column.id, column]));
  const edits = input.columns === undefined ? [] : list(input.columns, "Columns", 1, 128);
  const drops = input.drop === undefined ? [] : list(input.drop, "Dropped columns", 1, 128);
  const touched = new Set<string>();
  const additions: Fields[] = [];
  function prior(name: unknown) {
    const column = namedColumn(table, name);
    if (touched.has(column.id)) throw new TableError("duplicate_column", "Change each column once.");
    touched.add(column.id);
    return column;
  }
  for (const name of drops) retained.delete(prior(name).id);
  for (const edit of edits) {
    const { column, ...definition } = fields(edit, ["column", "name", "type", "options"]);
    if (column === undefined) {
      additions.push(definition);
      continue;
    }
    const previous = prior(column);
    retained.set(previous.id, editColumn(previous, definition));
  }
  const columns = [...retained.values(), ...additions];
  if (input.order === undefined) return columns;
  const ordered = list(input.order, "Column order", columns.length, columns.length);
  const byName = new Map(columns.map(c => [c.name, c]));
  if (byName.size !== columns.length) throw new TableError("duplicate_column", "Use unique column names.");
  return ordered.map(name => {
    const column = byName.get(name);
    if (!column || !byName.delete(name)) throw new TableError("invalid_order", "List every final column name once.");
    return column;
  });
}

export function isInsertOnly(operation: string, input: unknown) {
  return operation === "rows" && !!input && typeof input === "object" && Object.hasOwn(input, "insert") &&
    !Object.hasOwn(input, "update") && !Object.hasOwn(input, "delete");
}

function decodeAppendRows(table: TableView, raw: unknown) {
  if (typeof raw === "string") {
    const numeric = new Set(table.columns.filter(column => column.type === "number").map(column => column.name));
    try {
      return JSON.parse(raw, (key: string, value: unknown, context?: { source?: string }) => {
        if (typeof value !== "number" || !numeric.has(key)) return value;
        // Keep the original token even when the numeric value rounded to a safe integer.
        if (context?.source) return context.source;
        throw new TableError("invalid_value", "Use decimal strings for number columns.");
      }) as unknown;
    } catch (error) {
      if (error instanceof TableError) throw error;
    }
  }
  throw new TableError("invalid_table_arguments", "Supply rowsJson as a JSON array encoded in a string.");
}

function tableChange(operation: string, table: TableView, input: Fields, refs: TableReferences) {
  if (operation === "append" || isInsertOnly(operation, input)) {
    refs.requireInsert(table);
    const rows = operation === "append" ? { insert: decodeAppendRows(table, input.insert) } : input;
    return rowActions(table, rows, refs);
  }
  refs.requireTable(table, operation !== "rows");
  if (operation === "rows") return rowActions(table, input, refs);
  const target = { tableId: table.id, expectedRevision: table.revision };
  if (operation === "delete") return { kind: "deleteTable", ...target };
  return { kind: "schema", ...target, name: input.name === undefined ? table.name : input.name,
    description: input.description === undefined ? table.description : input.description,
    columns: schemaColumns(table, input) };
}

const editable = {
  append: ["table", "insert"],
  rows: ["table", "insert", "update", "delete"],
  schema: ["table", "name", "description", "columns", "drop", "order"],
  delete: ["table"],
};

export async function runTableChange(
  database: AgentTableAccess, refs: TableReferences, byName: ByName,
  operation: string, raw: unknown, requestId: string, digest: string,
) {
  const replay = await database.replay(requestId, digest);
  if (operation === "notes") {
    const patch = fields(raw, ["notes", "details"]);
    const result = replay ?? await database.change({
      requestId, kind: "notes", ...patch, expectedRevision: refs.requireNotes(Object.hasOwn(patch, "details")),
    }, digest);
    return { changed: result.changed, revision: result.revision };
  }
  if (operation === "create") {
    const input = creation(raw);
    const result = replay ?? await database.change({ requestId, ...input }, digest);
    const name = label(input.name);
    refs.rememberTable({ id: result.tableId, name, revision: result.revision, schemaRevision: 1 });
    return { table: name, changed: result.changed, revision: result.revision };
  }
  if (operation === "restore") {
    const { item } = fields(raw, ["item"]);
    const result = replay ?? await database.change({ requestId, kind: "restore", ...refs.requireTrash(item) }, digest);
    return { changed: result.changed, revision: result.revision };
  }
  if (!Object.hasOwn(editable, operation)) throw new TableError("unknown_table_operation", "Unknown operation.");
  const input = fields(raw, editable[operation as keyof typeof editable]);
  const name = label(input.table);
  const result = replay ?? await database.change({
    requestId, ...tableChange(operation, await byName(name), input, refs),
  }, digest);
  return { table: input.name ?? name, changed: result.changed, revision: result.revision };
}
