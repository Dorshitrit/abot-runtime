import { randomUUID } from "node:crypto";
import { TableError, type Column, type Fields, type Table, type TableEdit } from "./contracts.js";
import { changeRows, initialRows, touch, verifyConversion } from "./rows.js";
import { atField, columnDefinition, expectRevision, fields, identifier, label, list, text, uniqueNames } from "./validation.js";

export function activeTable(tables: readonly Table[], input: unknown): Table {
  const id = identifier(input);
  const table = tables.find(item => item.id === id && !item.deletedAt);
  if (!table) throw new TableError("table_not_found", "This table is unavailable.", 404);
  return table;
}

export function reserveName(tables: Table[], name: string, except?: string) {
  const otherNames = tables.filter(t => t.id !== except && !t.deletedAt).map(t => t.name);
  uniqueNames([...otherNames, name]);
}

function proposedColumns(raw: unknown, previous: Column[]): Column[] {
  const existing = new Map(previous.filter(column => !column.deletedAt).map(column => [column.id, column]));
  const columns = list(raw, "Columns", 1, 128).map((value, index) =>
    atField("Column " + (index + 1), () => {
      const input = fields(value, ["id", "name", "type", "options"]);
      if (input.id === undefined) return columnDefinition(input, randomUUID());
      const id = identifier(input.id);
      if (!existing.delete(id)) throw new TableError("column_not_found", "Column is missing or repeated.", 409);
      return columnDefinition(input, id);
    }));
  uniqueNames(columns.map(c => c.name));
  return columns;
}

export function createTable(tables: Table[], input: Fields, edit: TableEdit): Table {
  fields(input, ["kind", "requestId", "name", "description", "columns", "rows"]);
  const name = label(input.name);
  reserveName(tables, name);
  const columns = proposedColumns(input.columns, []);
  return {
    id: randomUUID(), name, description: text(input.description ?? "", "Description", 2000),
    columns, rows: initialRows(input.rows, columns, edit),
    revision: 1, schemaRevision: 1, createdAt: edit.updatedAt, ...edit,
  };
}

function replaceSchema(tables: Table[], table: Table, input: Fields, edit: TableEdit) {
  fields(input, ["kind", "requestId", "tableId", "expectedRevision", "name", "description", "columns"]);
  expectRevision(input.expectedRevision, table.revision);
  const name = label(input.name);
  const description = text(input.description, "Description", 2000);
  reserveName(tables, name, table.id);
  const columns = proposedColumns(input.columns, table.columns);
  const previous = table.columns.filter(column => !column.deletedAt);
  const different = JSON.stringify(columns) !== JSON.stringify(previous);
  const sameDetails = table.name === name && table.description === description;
  if (!different && sameDetails) return { changed: 0, cleanup: false };
  const old = new Map(previous.map(column => [column.id, column]));
  for (const column of columns) {
    const prior = old.get(column.id);
    if (prior) verifyConversion(table, prior, column, edit);
    old.delete(column.id);
  }
  const deleted = table.columns.filter(column => column.deletedAt);
  for (const removed of old.values()) deleted.push({ ...removed, deletedAt: edit.updatedAt });
  // Only omitted columns may differ. Retained columns must keep their definitions and order.
  const cleanup = sameDetails && old.size > 0 &&
    JSON.stringify(previous.filter(column => !old.has(column.id))) === JSON.stringify(columns);
  table.name = name;
  table.description = description;
  table.columns = [...columns, ...deleted];
  if (different) table.schemaRevision++;
  touch(table, edit);
  return { changed: 1, cleanup };
}

export function editTable(tables: Table[], table: Table, input: Fields, edit: TableEdit) {
  if (input.kind === "schema") return replaceSchema(tables, table, input, edit);
  if (input.kind === "deleteTable") {
    fields(input, ["kind", "requestId", "tableId", "expectedRevision"]);
    expectRevision(input.expectedRevision, table.revision);
    table.deletedAt = edit.updatedAt;
    table.schemaRevision++;
    touch(table, edit);
    return { changed: 1, cleanup: true };
  }
  if (input.kind !== "rows") throw new TableError("unknown_change", "Unknown table operation.");
  fields(input, ["kind", "requestId", "tableId", "schemaRevision", "actions"]);
  expectRevision(input.schemaRevision, table.schemaRevision);
  const changed = changeRows(table, input.actions, edit);
  const cleanup = Array.isArray(input.actions) && input.actions.every(action => action.kind === "delete");
  return { changed, cleanup };
}
