import { TableError, type AgentTableAccess } from "../../../agent-database/index.js";
import { fields } from "../../../agent-database/validation.js";
import type { TableReferences } from "./references.js";

/** Offsets count Unicode code points, just like the editor. Bound the serialized result too. */
export async function readNoteDetails(
  database: AgentTableAccess, refs: TableReferences, raw: unknown, fits: (page: unknown) => boolean, executionId: string,
) {
  const { offset = 0 } = fields(raw, ["offset"]);
  const result = await database.query({ kind: "notes" });
  if (!("details" in result)) throw new TableError("notes_unavailable", "Cannot read Agent Notes.");
  const points = Array.from(result.details);
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
      (offset !== 0 && offset >= points.length)) {
    throw new TableError("invalid_offset", "Start at zero or use nextOffset from the last page.");
  }
  let length = points.length - offset;
  while (true) {
    const end = offset + length;
    const nextOffset = end < points.length ? end : undefined;
    const page = {
      details: points.slice(offset, end).join(""), offset, total: points.length,
      ...(nextOffset !== undefined ? { nextOffset } : {}),
    };
    if (fits(page)) {
      if (points.length) refs.stageDetailPage(executionId, result.revision, offset, nextOffset);
      return page;
    }
    if (length <= 1) throw new TableError("notes_page_too_wide", "No room for an Agent Notes page.");
    length = Math.floor(length / 2);
  }
}
