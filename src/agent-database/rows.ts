import { randomUUID } from "node:crypto";
import { TableError, type Cell, type Column, type Row, type Table, type TableEdit, type Values } from "./contracts.js";
import { atField, cellValue, expectRevision, fields, identifier, list } from "./validation.js";

function validatedValues(raw: unknown, columns: Column[], index: number, initial = false): Values {
  const byKey = new Map(columns.map(column => [initial ? column.name : column.id, column]));
  const entries = fields(raw, [...byKey.keys()]);
  const result: Values = {};
  for (const [key, input] of Object.entries(entries)) {
    const column = byKey.get(key)!;
    result[column.id] = atField(column.name, () => cellValue(column, input), { index, column: key });
  }
  return result;
}

export function newRow(values: Values, edit: TableEdit): Row {
  return {
    id: randomUUID(), revision: 1, values, createdAt: edit.updatedAt, ...edit,
  };
}

export function initialRows(rows: unknown, columns: Column[], edit: TableEdit): Row[] {
  if (rows === undefined) return [];
  return list(rows, "Rows", 0, 1000).map((input, index) =>
    atField("Row " + (index + 1), () => newRow(validatedValues(input, columns, index, true), edit)));
}

export function touch(item: Table | Row, edit: TableEdit) {
  item.revision++;
  item.updatedAt = edit.updatedAt;
  item.updatedBy = edit.updatedBy;
}

function patchRow(row: Row, updates: Values): boolean {
  const keys = Object.keys(updates);
  if (!keys.length) throw new TableError("missing_values", "Select at least one field to change.");
  const changed = keys.some(key => (row.values[key] ?? null) !== updates[key]);
  if (changed) Object.assign(row.values, updates);
  return changed;
}

function editRow(
  input: unknown, index: number, columns: Column[], rows: Map<string, Row>, touched: Set<string>, edit: TableEdit,
): boolean {
  const change = fields(input, ["kind", "id", "revision", "values"]);
  if (change.kind !== "update" && change.kind !== "delete") {
    throw new TableError("invalid_action", "Choose insert, update or delete.");
  }
  const id = identifier(change.id);
  const row = rows.get(id);
  if (!row || row.deletedAt) throw new TableError("row_not_found", "This row is unavailable.", 404);
  if (touched.has(id)) throw new TableError("repeated_row", "Combine changes to the same row.");
  touched.add(id);
  expectRevision(change.revision, row.revision);
  if (change.kind === "delete") {
    fields(input, ["kind", "id", "revision"]);
    row.deletedAt = edit.updatedAt;
  } else if (!patchRow(row, validatedValues(change.values, columns, index))) {
    return false;
  }
  touch(row, edit);
  return true;
}

/** The store discards the transaction's isolated snapshot if any action fails. */
export function changeRows(table: Table, actions: unknown, edit: TableEdit): number {
  const columns = table.columns.filter(column => !column.deletedAt);
  const byId = new Map(table.rows.map(row => [row.id, row]));
  const touched = new Set<string>();
  const batch = list(actions, "Changes", 1, 1000);
  let count = 0;
  function apply(input: unknown, index: number) {
    const action = fields(input, ["kind", "id", "revision", "values"]);
    if (action.kind !== "insert") return editRow(action, index, columns, byId, touched, edit);
    fields(action, ["kind", "values"]);
    table.rows.push(newRow(validatedValues(action.values, columns, index), edit));
    return true;
  }
  for (const [index, item] of batch.entries()) {
    if (atField("Change " + (index + 1), () => apply(item, index))) count++;
  }
  if (count) touch(table, edit);
  return count;
}

function convert(value: Cell, target: Column): Cell {
  if (value === null) return null;
  if (target.type === "text") return String(value);
  if (target.type === "boolean" && value === "true") return true;
  if (target.type === "boolean" && value === "false") return false;
  const converted = cellValue(target, value);
  if (converted !== value) throw new TableError("lossy_conversion", "Conversion would change the original value.");
  return converted;
}

export function verifyConversion(table: Table, previous: Column, next: Column, edit: TableEdit) {
  if (previous.type === next.type && next.type !== "choice") return;
  for (const [index, row] of table.rows.entries()) {
    if (!Object.hasOwn(row.values, next.id)) continue;
    const input = row.values[next.id]!;
    const output = atField("Row " + (index + 1) + " · " + next.name, () => convert(input, next));
    if (input === output) continue;
    row.values[next.id] = output;
    touch(row, edit);
  }
}
