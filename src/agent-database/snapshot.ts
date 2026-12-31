import { TableError, type DatabaseSnapshot, type Table, type TableEdit } from "./contracts.js";
import { AGENT_NOTES_ID, notesValue } from "./notes.js";
import { parsePreferences, parseSharedProfiles } from "./note-preferences.js";
import { cellValue, columnDefinition, fields, identifier, label, text, uniqueNames } from "./validation.js";

function requireSnapshot(condition: unknown): asserts condition {
  if (!condition) throw new Error("invalid_snapshot");
}

function assignId(ids: Set<string>, raw: string) {
  const id = identifier(raw);
  requireSnapshot(!ids.has(id));
  ids.add(id);
}

function checkRevision(item: TableEdit & { revision: number }) {
  requireSnapshot(item.updatedBy === "user" || item.updatedBy === "agent");
  requireSnapshot(Number.isSafeInteger(item.revision) && item.revision > 0);
  requireSnapshot(new Date(item.updatedAt).toISOString() === item.updatedAt);
}

function checkEdit(item: Table | Table["rows"][number]) {
  checkRevision(item);
  requireSnapshot(new Date(item.createdAt).toISOString() === item.createdAt);
  if (item.deletedAt !== undefined) requireSnapshot(new Date(item.deletedAt).toISOString() === item.deletedAt);
}

function checkNotes(stored: DatabaseSnapshot["agentNotes"]) {
  if (stored === undefined) return;
  fields(stored, ["notes", "details", "preferences", "sharedWith", "revision", "updatedAt", "updatedBy"]);
  checkRevision(stored);
  notesValue(stored.notes, "notes");
  if (stored.details !== undefined) notesValue(stored.details, "details");
  if (stored.preferences !== undefined) parsePreferences(stored.preferences);
  if (stored.sharedWith !== undefined) parseSharedProfiles(stored.sharedWith);
}

function checkTable(table: Table) {
  checkEdit(table);
  requireSnapshot(label(table.name) === table.name);
  text(table.description, "Description", 2000);
  requireSnapshot(Number.isSafeInteger(table.schemaRevision) && table.schemaRevision > 0);
  requireSnapshot(Array.isArray(table.columns) && Array.isArray(table.rows));
  const visible = table.columns.filter(c => !c.deletedAt);
  requireSnapshot(visible.length > 0 && visible.length <= 128);
  uniqueNames(visible.map(c => c.name));
  const ids = new Set<string>();
  for (const column of table.columns) {
    assignId(ids, column.id);
    const parsed = columnDefinition({ ...column }, column.id);
    requireSnapshot(parsed.name === column.name && JSON.stringify(parsed.options) === JSON.stringify(column.options));
    if (column.deletedAt !== undefined) requireSnapshot(new Date(column.deletedAt).toISOString() === column.deletedAt);
  }
  const columns = new Map(table.columns.map(c => [c.id, c]));
  for (const row of table.rows) {
    assignId(ids, row.id);
    checkEdit(row);
    requireSnapshot(row.values && typeof row.values === "object" && !Array.isArray(row.values));
    for (const [id, value] of Object.entries(row.values)) {
      const column = columns.get(id);
      requireSnapshot(column && cellValue(column, value) === value);
    }
  }
}

/** Reject a foreign or damaged snapshot before exposing or overwriting any of its contents. */
export function decodeSnapshot(content: Uint8Array): DatabaseSnapshot {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
    const data = JSON.parse(text) as DatabaseSnapshot;
    requireSnapshot(data.version === 1 && Array.isArray(data.tables) && Array.isArray(data.receipts));
    checkNotes(data.agentNotes);
    const ids = new Set([AGENT_NOTES_ID]);
    for (const table of data.tables) {
      assignId(ids, table.id);
      checkTable(table);
    }
    uniqueNames(data.tables.filter(t => !t.deletedAt).map(t => t.name));
    const requests = new Set<string>();
    for (const receipt of data.receipts) {
      assignId(requests, receipt.id);
      requireSnapshot(typeof receipt.digest === "string" && /^[0-9a-f]{64}$/.test(receipt.digest));
      identifier(receipt.result.tableId);
      const initialNoop = receipt.result.tableId === AGENT_NOTES_ID && receipt.result.changed === 0;
      requireSnapshot(Number.isSafeInteger(receipt.result.revision) && receipt.result.revision >= (initialNoop ? 0 : 1));
      requireSnapshot(Number.isSafeInteger(receipt.result.changed) && receipt.result.changed >= 0);
    }
    return data;
  } catch {
    throw new TableError("storage_invalid", "This database is unreadable or uses an unsupported version. Its contents have been preserved.", 503);
  }
}
