import { TableError, type Fields, type Table, type TableEdit, type TrashItem, type TrashTarget } from "./contracts.js";
import { touch } from "./rows.js";
import { reserveName } from "./tables.js";
import { fields, identifier, uniqueNames } from "./validation.js";

export const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function expiresAt(deletedAt: string) {
  return new Date(Date.parse(deletedAt) + RETENTION_MS).toISOString();
}

export function listTrash(tables: readonly Table[]): { items: TrashItem[] } {
  const items: TrashItem[] = [];
  for (const table of tables) {
    function add(kind: TrashTarget, id: string, label: string, deletedAt: string) {
      items.push({ tableId: table.id, tableName: table.name, kind, id, label, deletedAt, expiresAt: expiresAt(deletedAt) });
    }
    if (table.deletedAt) {
      add("table", table.id, table.name, table.deletedAt);
      continue;
    }
    for (const column of table.columns) {
      if (column.deletedAt) add("column", column.id, column.name, column.deletedAt);
    }
    const visible = table.columns.filter(c => !c.deletedAt);
    for (const row of table.rows) {
      if (!row.deletedAt) continue;
      const value = visible.map(column => row.values[column.id]).find(cell => cell != null && cell !== "");
      add("row", row.id, String(value ?? "Empty row").slice(0, 120), row.deletedAt);
    }
  }
  return { items: items.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt)) };
}

function removeColumns(table: Table, ids: Set<string>) {
  if (!ids.size) return;
  table.columns = table.columns.filter(c => !ids.has(c.id));
  for (const row of table.rows) {
    for (const id of ids) delete row.values[id];
  }
}

export function removeExpired(tables: Table[], cutoff: string): boolean {
  let changed = false;
  const expired = (entry: { deletedAt?: string }) => Boolean(entry.deletedAt && entry.deletedAt <= cutoff);
  for (let i = tables.length - 1; i >= 0; i--) {
    const table = tables[i]!;
    if (expired(table)) {
      tables.splice(i, 1);
      changed = true;
      continue;
    }
    if (table.rows.some(expired)) {
      table.rows = table.rows.filter(row => !expired(row));
      changed = true;
    }
    const columns = new Set(table.columns.filter(expired).map(c => c.id));
    if (columns.size) changed = true;
    removeColumns(table, columns);
  }
  return changed;
}

/** Bind to one deletion. A stale Trash view cannot purge a restored and deleted-again record. */
function requireDeleted<T extends {deletedAt?: string}>(entry: T | undefined, expected: unknown): T {
  if (!entry?.deletedAt || entry.deletedAt !== expected) {
    throw new TableError("trash_conflict", "This item is no longer in Trash. Refresh the list.", 409);
  }
  return entry;
}

function updateDeletedTable(tables: Table[], table: Table, input: Fields) {
  requireDeleted(table, input.deletedAt);
  if (input.kind === "purge") {
    tables.splice(tables.indexOf(table), 1);
    return;
  }
  reserveName(tables, table.name, table.id);
  delete table.deletedAt;
  table.schemaRevision++;
}

function updateDeletedRow(table: Table, input: Fields, edit: TableEdit) {
  const row = requireDeleted(table.rows.find(r => r.id === input.id), input.deletedAt);
  if (input.kind === "purge") {
    table.rows.splice(table.rows.indexOf(row), 1);
    return;
  }
  delete row.deletedAt;
  touch(row, edit);
}

function updateDeletedColumn(table: Table, input: Fields) {
  const column = requireDeleted(table.columns.find(c => c.id === input.id), input.deletedAt);
  if (input.kind === "purge") {
    removeColumns(table, new Set([column.id]));
    return;
  }
  const active = table.columns.filter(c => !c.deletedAt);
  if (active.length >= 128) throw new TableError("too_many_columns", "Make room for another column.", 409);
  uniqueNames([...active.map(c => c.name), column.name]);
  delete column.deletedAt;
  table.schemaRevision++;
}

export function changeTrash(tables: Table[], table: Table, input: Fields, edit: TableEdit): void {
  fields(input, ["kind", "requestId", "tableId", "target", "id", "deletedAt"]);
  const id = identifier(input.id);
  if (input.target === "table" && id === table.id) {
    updateDeletedTable(tables, table, input);
  } else if (!table.deletedAt && input.target === "row") {
    updateDeletedRow(table, input, edit);
  } else if (!table.deletedAt && input.target === "column") {
    updateDeletedColumn(table, input);
  } else {
    throw new TableError("invalid_trash_target", "Select a deleted table, row or column.");
  }
  touch(table, edit);
}
