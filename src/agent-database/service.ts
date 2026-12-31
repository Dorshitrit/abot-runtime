import { createHash } from "node:crypto";
import {
  TableError, type ChangeResult, type DatabaseSnapshot, type Fields, type SnapshotStore, type TableEdit,
} from "./contracts.js";
import { queryTables } from "./queries.js";
import { changeNotes, currentNotes } from "./notes.js";
import { homePreferences } from "./note-preferences.js";
import { activeTable, createTable, editTable } from "./tables.js";
import { changeTrash, listTrash, removeExpired, RETENTION_MS } from "./trash.js";
import { fields, identifier } from "./validation.js";

type Author = TableEdit["updatedBy"];

function digestChange(input: Fields, author: Author) {
  // Digest only. Deleting content must also remove it from retained receipts.
  const serialized = JSON.stringify(input, (_key, value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  // Existing human receipts keep their original digest.
  const hash = createHash("sha256");
  if (author === "agent") hash.update("agent\0");
  return hash.update(serialized).digest("hex");
}

function agentDigest(logicalDigest: string) {
  if (typeof logicalDigest !== "string" || !/^[0-9a-f]{64}$/.test(logicalDigest)) {
    throw new TableError("invalid_digest", "Invalid change digest.");
  }
  return createHash("sha256").update("agent-request\0").update(logicalDigest).digest("hex");
}

function priorResult(snapshot: DatabaseSnapshot, id: string, digest: string) {
  const prior = snapshot.receipts.find(receipt => receipt.id === id);
  if (prior && prior.digest !== digest) {
    throw new TableError("request_conflict", "This request already identifies a different change.", 409);
  }
  return prior?.result;
}

function editStamp(table: TableEdit | undefined, timestamp: number, updatedBy: Author): TableEdit {
  // Bind two consecutive deletions of the same item to distinct instants.
  const time = table ? Math.max(timestamp, Date.parse(table.updatedAt) + 1) : timestamp;
  return { updatedAt: new Date(time).toISOString(), updatedBy };
}

function mutate(snapshot: DatabaseSnapshot, input: Fields, timestamp: number, author: Author) {
  if (input.kind === "notes") {
    return changeNotes(snapshot, input, editStamp(snapshot.agentNotes, timestamp, author));
  }
  const { tables } = snapshot;
  if (input.kind === "create") {
    const table = createTable(tables, input, editStamp(undefined, timestamp, author));
    tables.push(table);
    return { result: { tableId: table.id, revision: table.revision, changed: 1 }, cleanup: false };
  }
  if (input.kind === "restore" || input.kind === "purge") {
    const table = tables.find(t => t.id === input.tableId);
    if (!table) throw new TableError("table_not_found", "This table is unavailable.", 404);
    changeTrash(tables, table, input, editStamp(table, timestamp, author));
    return { result: { tableId: table.id, revision: table.revision, changed: 1 }, cleanup: input.kind === "purge" };
  }
  const table = activeTable(tables, input.tableId);
  const { changed, cleanup } = editTable(tables, table, input, editStamp(table, timestamp, author));
  return { result: { tableId: table.id, revision: table.revision, changed }, cleanup };
}

function notesPage(snapshot: DatabaseSnapshot, author: Author) {
  const record = currentNotes(snapshot);
  if (author === "user") return record;
  const { notes, details, revision, updatedAt, updatedBy } = record;
  return { notes, details, revision, ...(updatedAt && { updatedAt, updatedBy }) };
}

function isOwnerPreferencesQuery(input: unknown, author: Author) {
  if (author !== "user" || !input || typeof input !== "object") return false;
  return "kind" in input && input.kind === "preferences";
}

function project(snapshot: DatabaseSnapshot, input: unknown, author: Author) {
  const kind = input && typeof input === "object" && "kind" in input ? input.kind : undefined;
  if (kind === "notes") {
    fields(input, ["kind"]);
    return notesPage(snapshot, author);
  }
  if (kind === "trash") {
    fields(input, ["kind"]);
    return listTrash(snapshot.tables);
  }
  return queryTables(snapshot.tables, input);
}

/** A transaction owns its private snapshot. A rejected change never commits a partial batch. */
export function createTableService(store: SnapshotStore, now: () => number = Date.now, author: Author = "user") {
  return {
    async query(input: unknown) {
      // Rendering Home must not invoke the table catalog's Trash cleanup.
      if (isOwnerPreferencesQuery(input, author)) {
        fields(input, ["kind"]);
        return homePreferences(currentNotes(await store.read()));
      }
      const snapshot = await store.read();
      const cutoff = new Date(now() - RETENTION_MS).toISOString();
      if (!removeExpired(snapshot.tables, cutoff)) return project(snapshot, input, author);
      // Recheck under the writer lock instead of saving an earlier read over a concurrent edit.
      return store.transaction(current => {
        const changed = removeExpired(current.tables, cutoff);
        return { result: project(current, input, author), changed, cleanup: true };
      });
    },
    async change(raw: unknown, logicalDigest?: string): Promise<ChangeResult> {
      const input = fields(structuredClone(raw), ["requestId", "kind", "tableId", "name", "description", "columns",
        "rows", "expectedRevision", "schemaRevision", "actions", "target", "id", "deletedAt", "notes", "details",
        ...(author === "user" ? ["preferences", "sharedWith"] : [])]);
      const id = identifier(input.requestId);
      const digest = author === "agent" && logicalDigest !== undefined
        ? agentDigest(logicalDigest) : digestChange(input, author);
      return store.transaction(snapshot => {
        if (author === "agent" && input.kind === "purge") {
          throw new TableError("table_purge_forbidden", "Only the user can permanently delete table data.", 403);
        }
        const prior = priorResult(snapshot, id, digest);
        if (prior) return { result: prior, changed: false };
        const timestamp = now();
        removeExpired(snapshot.tables, new Date(timestamp - RETENTION_MS).toISOString());
        const { result, cleanup } = mutate(snapshot, input, timestamp, author);
        snapshot.receipts.push({ id, digest, result });
        return { result, changed: true, cleanup };
      });
    },
  };
}

/** Resolve an uncertain agent submission before looking up names it might have changed. */
export async function replayAgentChange(store: SnapshotStore, requestId: string, logicalDigest: string) {
  const id = identifier(requestId);
  const digest = agentDigest(logicalDigest);
  return priorResult(await store.read(), id, digest);
}
