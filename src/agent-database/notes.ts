import { TableError, type AgentNotes, type DatabaseSnapshot, type Fields, type TableEdit } from "./contracts.js";
import { expectRevision, fields } from "./validation.js";
import { noteSettingsChange } from "./note-preferences.js";

export const AGENT_NOTES_LIMIT = 800;
export const AGENT_NOTES_DETAILS_LIMIT = 8_000;
export const AGENT_NOTES_ID = "agent-notes";

/** A fixed record outside the editable catalog. Older snapshots have only a summary. */
export function currentNotes(snapshot?: DatabaseSnapshot): AgentNotes {
  const stored = snapshot?.agentNotes;
  if (!stored) return { notes: "", details: "", revision: 0 };
  return { ...stored, details: stored.details ?? "" };
}

/** The request cache must never retain the on-demand text. */
export function notesContext(snapshot?: DatabaseSnapshot) {
  const { notes, revision, details, preferences } = currentNotes(snapshot);
  return { notes, revision, hasDetails: details.length > 0, ...(preferences && { preferences }) };
}

export function notesValue(raw: unknown, field: "notes" | "details"): string {
  const limit = field === "notes" ? AGENT_NOTES_LIMIT : AGENT_NOTES_DETAILS_LIMIT;
  // Bound the allocation before counting Unicode code points, including astral characters.
  if (typeof raw !== "string" || raw.length > 2 * limit || [...raw].length > limit) {
    throw new TableError("invalid_text", "Agent Notes " + field + " must be text up to " + limit + " characters.");
  }
  return raw;
}

const userSettings = ["preferences", "sharedWith"];
const textFields = ["notes", "details"];

function requireNoteChange(input: Fields, edit: TableEdit) {
  const writable = edit.updatedBy === "user" ? [...textFields, ...userSettings] : textFields;
  fields(input, ["kind", "requestId", "expectedRevision", ...writable]);
  if (writable.some(key => Object.hasOwn(input, key))) return;
  throw new TableError("missing_values", "Supply at least one Agent Notes field.");
}

export function changeNotes(snapshot: DatabaseSnapshot, input: Fields, edit: TableEdit) {
  requireNoteChange(input, edit);
  const previous = currentNotes(snapshot);
  expectRevision(input.expectedRevision, previous.revision);
  const notes = Object.hasOwn(input, "notes") ? notesValue(input.notes, "notes") : previous.notes;
  const details = Object.hasOwn(input, "details") ? notesValue(input.details, "details") : previous.details;
  const metadata = noteSettingsChange(input, previous);
  const changed = Number(metadata.changed || notes !== previous.notes || details !== previous.details);
  const revision = previous.revision + changed;
  if (!Number.isSafeInteger(revision)) throw new TableError("revision_limit", "Cannot update Agent Notes.", 409);
  if (changed) snapshot.agentNotes = { notes, details, ...metadata.settings, revision, ...edit };
  const cleanup = changed === 1 && metadata.cleanup && (notes === "" || notes === previous.notes)
    && (details === "" || details === previous.details);
  return { result: { tableId: AGENT_NOTES_ID, revision, changed }, cleanup };
}
