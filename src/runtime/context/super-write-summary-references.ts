import { isDeepStrictEqual } from "node:util";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallLedgerHead } from "../orchestration/role-calls/contracts.js";
import { isRecord } from "../validation/strict-record.js";
import type { RequestToolResult } from "./request-tool-results.js";
import { bindRequestToolResultsMessage, readBoundRequestToolResultsView } from "./request-tool-results-message-binding.js";
import { mapHandoffRows, type HandoffRow } from "./super-result-handoff-copies.js";

export type FileWrites = Readonly<{ paths: readonly string[]; omitted: number }>;
type WriteOrigin = Readonly<{ head: RoleCallLedgerHead; rows: ReadonlyMap<string, HandoffRow> }>;

const writeOrigins = new WeakMap<ChatMessage, WriteOrigin>();
const coveredReceipts = new WeakMap<ChatMessage, Readonly<{
  head: RoleCallLedgerHead;
  ids: ReadonlySet<string>;
}>>();

/** Only the Supervisor's verified projection knows which summaries became references.
 * Neither a matching ID nor rebinding a copy of the JSON establishes coverage. */
export function bindCoveredSupervisorReceipts(
  message: ChatMessage, head: RoleCallLedgerHead, ids: ReadonlySet<string>,
): void {
  if (ids.size) coveredReceipts.set(message, { head, ids });
}

export function coveredSupervisorReceiptIds(message: ChatMessage, head: RoleCallLedgerHead) {
  const coverage = coveredReceipts.get(message);
  return coverage?.head === head ? coverage.ids : undefined;
}

/** Diagnostic and yielded-output projections add fields without replacing receipts. */
export function carrySupervisorReceiptCoverage(source: ChatMessage, projected: ChatMessage): ChatMessage {
  const coverage = coveredReceipts.get(source);
  if (coverage && readBoundRequestToolResultsView(source) === readBoundRequestToolResultsView(projected))
    coveredReceipts.set(projected, coverage);
  return projected;
}

/** Bind only the rows enriched in this render, before adding paths. A copied field carries no authority. */
export function enrichFileWriteReceipts(
  source: ChatMessage, direct: ReadonlySet<string>, retained: ReadonlyMap<string, FileWrites>,
  supervisorHead?: RoleCallLedgerHead,
): ChatMessage {
  const view = readBoundRequestToolResultsView(source);
  if (!view) return source;
  const packet: unknown = JSON.parse(source.content);
  if (!isRecord(packet)) return source;
  const rows = new Map<string, HandoffRow>();
  const projected = mapHandoffRows(packet, "results", row => {
    const id = row.executionId;
    if (typeof id !== "string" || !direct.has(id)) return row;
    const appliedFileWrites = retained.get(id);
    if (!appliedFileWrites) return row;
    rows.set(id, row);
    return { ...row, appliedFileWrites };
  });
  const enriched = bindRequestToolResultsMessage(view, JSON.stringify(projected));
  if (supervisorHead) writeOrigins.set(enriched, { head: supervisorHead, rows });
  return enriched;
}

/** Enrichment may add paths, but must not authorize an otherwise different receipt. */
export function matchesWriteOrigin(
  source: ChatMessage, head: RoleCallLedgerHead, canonical: RequestToolResult,
): boolean {
  const origin = writeOrigins.get(source);
  return origin?.head === head && isDeepStrictEqual(origin.rows.get(canonical.executionId), canonical);
}
