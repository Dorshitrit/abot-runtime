import { projectCanonicalRequestToolResult } from "../../context/canonical-capability-result.js";
import type { RequestContextBudget } from "../../context/request-context-contracts.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import { projectExecutionExcerptBudget } from "../execution-agent/capability-result-budget.js";
import { indexControlText } from "../execution-agent/compacted-control-text.js";
import { createSelectedResultLookup } from "../execution-agent/result-range-source.js";
import {
  type BoundLookup, createSelectedLookupSession, lookupMessage, resolveLookupReference,
} from "../execution-agent/selected-result-lookup.js";
import type { AuditorAssignment } from "./contracts.js";

export type AuditorLookupRequest = BoundLookup<"auditId">;

/** Bind only the selected receipts from the same frozen ledger used for this review.
 * The caller's action text stays outside the evidence bundle and the advisory. */
export function createAuditorSourceLookup(
  head: RoleCallLedgerHead, assignment: AuditorAssignment, budget: RequestContextBudget,
) {
  if (assignment.sourceRevision !== head.revision || !assignment.evidence.length) return;
  const { requestId } = head.state;
  const selected = new Map(assignment.evidence.map(row => [row.executionId, row.adapterResult]));
  if (selected.size !== assignment.selectedEvidenceIds.length ||
      assignment.selectedEvidenceIds.some(id => !selected.has(id))) return;
  const results = head.state.capabilityExecutions
    .filter(row => row.callId === assignment.callerCallId && row.status === "settled" &&
      selected.has(row.executionId) && selected.get(row.executionId) === row.exactResult)
    .map(row => projectCanonicalRequestToolResult(head, row));
  if (results.length !== selected.size) return;
  // No controls are inlined for the auditor, even for a short input.
  const controls = indexControlText(requestId, { results, sourceRevision: head.revision }, 0);
  const reader = createSelectedResultLookup(requestId, results, projectExecutionExcerptBudget(budget), controls);
  if (!reader) return;

  const binding = { auditId: assignment.auditId };
  const session = createSelectedLookupSession("auditId", "runtime_auditor_lookup_v1", {
    code: "auditor_lookup_invalid", path: "decision",
    message: "Choose a distinct lookup for this audit or return your verdict.",
  });
  const sources = reader.sources();
  const offer = {
    kind: "runtime_auditor_sources_v1", ...binding,
    use: "If details are missing, search_result_text or read_result_lines in the selected originals. Otherwise give your verdict.",
    authority: "passive_reference_only",
    sources,
    get remainingLookups() { return session.remaining(); },
  };
  const aliases = new Map(assignment.compactedSourceEvidence?.sources.map(row => [row.executionId, row.sourceRef]));
  function resolve(choice: AuditorLookupRequest) {
    return resolveLookupReference(choice, requestId, results, id => aliases.get(id));
  }
  // Keep each excerpt attributable when the source list no longer fits or the last lookup was used.
  const executionByRef = new Map(sources.map(row => [row.resultRef, row.executionId]));
  const identify = <T extends { resultRef: string }>(row: T) =>
    ({ ...row, executionId: executionByRef.get(row.resultRef) });
  return {
    offer,
    parse: (record: Record<string, unknown>, retainedCount?: number) =>
      session.parse(record, binding, resolve, retainedCount),
    collect(choice: AuditorLookupRequest) {
      const receipt = session.collect(choice, reader);
      const { result } = receipt;
      if (result.status === "searched") {
        return lookupMessage({ ...receipt, result: {
          ...result, matches: result.matches.map(identify), sources: result.sources.map(identify),
        } });
      }
      return lookupMessage(result.status === "read" ? { ...receipt, result: identify(result) } : receipt);
    },
  };
}
