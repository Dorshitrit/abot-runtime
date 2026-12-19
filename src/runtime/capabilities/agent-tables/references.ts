import { createHash, randomBytes } from "node:crypto";
import {
  TableError, type RowView, type TableView, type TrashItem, type TrashTarget,
} from "../../../agent-database/contracts.js";
import { fields, identifier, list, nameKey } from "../../../agent-database/validation.js";
import { AGENT_NOTES_DETAILS_LIMIT } from "../../../agent-database/notes.js";

type TableIdentity = Pick<TableView, "id" | "revision" | "schemaRevision" | "name">;
type SeenTable = Omit<TableIdentity, "name"> & { nameDigest: string };
type RowReference = {
  ref: string; tableId: string; id: string; revision: number; schemaRevision: number;
  /** A missing column was not displayed. Zero means fully read, a positive offset is the next unread character. */
  offsets: Record<string, number>;
};
type TrashReference = { ref: string; tableId: string; id: string; target: TrashTarget; deletedAt: string };
/** A zero offset marks a completed, nonempty read at the given revision. */
type DetailProgress = { revision: number; nextOffset: number };
type State = { tables: SeenTable[]; rows: RowReference[]; trash: TrashReference[]; details?: DetailProgress };

const MAX_TABLES = 32;
const MAX_REFERENCES = 96;

/** Size a page with the exact opaque handles before granting access to the included records. */
export function newReference(prefix: "r" | "d") {
  return prefix + randomBytes(6).toString("base64url");
}

export function staleTable(): never {
  throw new TableError("table_reference_stale", "Read the current table and use its returned references.", 409);
}

function revision(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) staleTable();
  return value;
}

function readOffsets(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) staleTable();
  const entries = Object.entries(raw);
  if (!entries.length || entries.length > 128) staleTable();
  return Object.fromEntries(entries.map(([id, next]) => {
    if (!Number.isSafeInteger(next) || next < 0 || next > 65_536) staleTable();
    return [identifier(id), next];
  }));
}

/** Checkpoint data is limited to identities, revisions, offsets and deletion times. Never copy record content. */
function restore(raw: unknown): State {
  if (raw === undefined || raw === null) return { tables: [], rows: [], trash: [] };
  const input = fields(raw, ["tables", "rows", "trash", "details"]);
  const used = new Set<string>();
  function reference(value: unknown, prefix: string) {
    const ref = identifier(value);
    if (ref[0] !== prefix || ref.length !== 9 || used.has(ref)) staleTable();
    used.add(ref);
    return ref;
  }
  const tables = list(input.tables, "Tables", 0, MAX_TABLES).map(item => {
    const entry = fields(item, ["id", "nameDigest", "schemaRevision", "revision"]);
    const nameDigest = identifier(entry.nameDigest);
    if (!/^[a-f0-9]{64}$/.test(nameDigest)) staleTable();
    return { id: identifier(entry.id), nameDigest, revision: revision(entry.revision),
      schemaRevision: revision(entry.schemaRevision) };
  });
  const rows = list(input.rows, "Rows", 0, MAX_REFERENCES).map(item => {
    const entry = fields(item, ["ref", "tableId", "id", "revision", "schemaRevision", "offsets"]);
    return { ref: reference(entry.ref, "r"), tableId: identifier(entry.tableId), id: identifier(entry.id),
      revision: revision(entry.revision), schemaRevision: revision(entry.schemaRevision), offsets: readOffsets(entry.offsets) };
  });
  const trash = list(input.trash, "Trash", 0, MAX_REFERENCES).map((item): TrashReference => {
    const entry = fields(item, ["ref", "tableId", "id", "target", "deletedAt"]);
    const { target, deletedAt } = entry;
    if (target !== "row" && target !== "column" && target !== "table") staleTable();
    if (typeof deletedAt !== "string" || !Number.isFinite(Date.parse(deletedAt))) staleTable();
    if (new Date(deletedAt).toISOString() !== deletedAt) staleTable();
    return { ref: reference(entry.ref, "d"), tableId: identifier(entry.tableId), id: identifier(entry.id),
      target, deletedAt };
  });
  if (input.details === undefined) return { tables, rows, trash };
  const page = fields(input.details, ["revision", "nextOffset"]);
  const nextOffset = page.nextOffset;
  if (typeof nextOffset !== "number" || !Number.isSafeInteger(nextOffset) ||
      nextOffset < 0 || nextOffset >= AGENT_NOTES_DETAILS_LIMIT) staleTable();
  return { tables, rows, trash, details: { revision: revision(page.revision), nextOffset } };
}

const digestName = (name: string) => createHash("sha256").update(nameKey(name)).digest("hex");

/** Random references prevent a previous request's first row from aliasing the next one's. */
export function tableReferences(restored?: unknown) {
  const state = restore(restored);
  // Bind edits to a delivered summary and any detail pages read during this request.
  // Never checkpoint the text or grant access to a new version through an old page.
  type Summary = { revision: number; hasDetails: boolean };
  let summary: Summary | undefined;
  // A delivered structure is valid for this decision only. It is never checkpointed as a read.
  let insertTarget: Pick<TableIdentity, "id" | "name" | "schemaRevision"> | undefined;
  // Pending results cannot authorize another operation in their batch or survive a checkpoint.
  const pending = new Map<string, DetailProgress>();

  function rememberTable({ id, name, revision, schemaRevision }: TableIdentity) {
    const nameDigest = digestName(name);
    state.tables = state.tables.filter(t => t.id !== id && t.nameDigest !== nameDigest);
    state.tables.push({ id, nameDigest, revision, schemaRevision });
    if (state.tables.length > MAX_TABLES) state.tables.shift();
  }

  function requireTable(table: TableView, wholeTable: boolean) {
    const seen = state.tables.find(t => t.id === table.id);
    if (!seen || seen.schemaRevision !== table.schemaRevision) staleTable();
    if (seen.nameDigest !== digestName(table.name)) staleTable();
    if (wholeTable && seen.revision !== table.revision) staleTable();
  }

  function requireInsert(table: TableView) {
    const target = insertTarget;
    insertTarget = undefined;
    if (!target) return requireTable(table, false);
    if (target.id !== table.id || target.name !== table.name || target.schemaRevision !== table.schemaRevision) staleTable();
  }

  function rememberRow(ref: string, table: TableView, row: RowView, offsets: Record<string, number>) {
    state.rows.push({ ref, tableId: table.id, schemaRevision: table.schemaRevision,
      id: row.id, revision: row.revision, offsets });
    if (state.rows.length > MAX_REFERENCES) state.rows.shift();
  }

  function requireRow(table: TableView, ref: unknown, columns: string[] = [], start = 0) {
    const row = state.rows.find(entry => entry.ref === ref);
    if (!row || row.tableId !== table.id || row.schemaRevision !== table.schemaRevision) staleTable();
    if (columns.some(id => row.offsets[id] !== start)) {
      throw new TableError("table_cell_incomplete",
        "Read the target column, following each nextStart in order. Use the final row reference to edit it.", 409);
    }
    return { id: row.id, revision: row.revision };
  }

  function rememberTrash(ref: string, { tableId, id, kind, deletedAt }: TrashItem) {
    state.trash.push({ ref, tableId, id, target: kind, deletedAt });
    if (state.trash.length > MAX_REFERENCES) state.trash.shift();
  }

  function requireTrash(ref: unknown) {
    const item = state.trash.find(entry => entry.ref === ref);
    if (!item) throw new TableError("missing_trash_item", "List Trash and select a returned item.");
    const { id, tableId, target, deletedAt } = item;
    return { id, tableId, target, deletedAt };
  }

  return { rememberTable, requireTable, requireInsert, rememberRow, requireRow, rememberTrash, requireTrash,
    observeInsertTarget(table: TableView | undefined) {
      insertTarget = table && { id: table.id, name: table.name, schemaRevision: table.schemaRevision };
    },
    observeNotes(current: Summary | undefined) {
      summary = current && { revision: current.revision, hasDetails: current.hasDetails };
    },
    stageDetailPage(id: string, revision: number, offset: number, nextOffset?: number) {
      if (offset !== 0 && (state.details?.revision !== revision || state.details.nextOffset !== offset)) {
        throw new TableError("notes_page_stale", "Restart note_details from the first page.", 409);
      }
      pending.set(id, { revision, nextOffset: nextOffset ?? 0 });
    },
    confirmDetailPages(includesResult: (id: string) => boolean) {
      for (const [id, page] of pending) {
        if (includesResult(id)) state.details = page;
      }
      pending.clear();
    },
    requireNotes(editDetails: boolean) {
      if (!summary) {
        throw new TableError("notes_not_in_context", "Agent Notes can only be edited when present in context.", 409);
      }
      if (editDetails && summary.hasDetails &&
          (state.details?.revision !== summary.revision || state.details.nextOffset !== 0)) {
        throw new TableError("notes_details_incomplete", "Read all current note_details pages before replacing details.", 409);
      }
      return summary.revision;
    },
    snapshot: (): unknown => structuredClone(state) };
}

export type TableReferences = ReturnType<typeof tableReferences>;
