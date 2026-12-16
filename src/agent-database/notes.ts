import { TableError, type AgentNotes, type DatabaseSnapshot, type Fields, type TableEdit } from "./contracts.js";
import { expectRevision, fields } from "./validation.js";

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
  const { notes, revision, details } = currentNotes(snapshot);
  return { notes, revision, hasDetails: details.length > 0 };
}

export function notesValue(raw: unknown, field: "notes" | "details"): string {
  const limit = field === "notes" ? AGENT_NOTES_LIMIT : AGENT_NOTES_DETAILS_LIMIT;
  // Bound the allocation before counting Unicode code points, including astral characters.
  if (typeof raw !== "string" || raw.length > 2 * limit || [...raw].length > limit) {
    throw new TableError("invalid_text", "Agent Notes " + field + " must be text up to " + limit + " characters.");
  }
  return raw;
}

export function changeNotes(snapshot: DatabaseSnapshot, input: Fields, edit: TableEdit) {
  fields(input, ["kind", "requestId", "notes", "details", "expectedRevision"]);
  const previous = currentNotes(snapshot);
  expectRevision(input.expectedRevision, previous.revision);
  const hasNotes = Object.hasOwn(input, "notes");
  const hasDetails = Object.hasOwn(input, "details");
  if (!hasNotes && !hasDetails) throw new TableError("missing_values", "Supply notes, details or both.");
  const notes = hasNotes ? notesValue(input.notes, "notes") : previous.notes;
  const details = hasDetails ? notesValue(input.details, "details") : previous.details;
  const changed = notes === previous.notes && details === previous.details ? 0 : 1;
  const revision = previous.revision + changed;
  if (!Number.isSafeInteger(revision)) throw new TableError("revision_limit", "Cannot update Agent Notes.", 409);
  if (changed) snapshot.agentNotes = { notes, details, revision, ...edit };
  const cleanup = changed === 1 && (notes === "" || notes === previous.notes)
    && (details === "" || details === previous.details);
  return { result: { tableId: AGENT_NOTES_ID, revision, changed }, cleanup };
}
