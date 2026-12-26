import type { ChatMessage } from "../../../model-gateway/types.js";
import { readExecutionResultTextFields } from "../../context/execution-result-window.js";
import {
  assertOperationSupervisionEvidenceContext, readOperationSupervisionEvidenceBinding,
} from "../../context/operation-supervision-evidence-binding.js";
import type { SemanticCompactionCheckpoint } from "../../context/semantic-compaction/contracts.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { ExecutionResultBudget } from "./capability-result-budget.js";
import { readRetainedResultLines, resultRefFor } from "./result-range-source.js";
import { distinctLookupMessages } from "./retained-lookup-projection.js";
import { countResultLines, safeLineTextBoundary } from "./retained-result-lines.js";

/** Trim only optional evidence, after removing lines already included in this provider view. */
export function fitInterventionExcerpts(rows: readonly ChatMessage[], fraction: number): readonly ChatMessage[] {
  if (fraction >= 1) return rows;
  let remaining = Math.floor(fraction * rows.reduce((size, row) => size + row.content.length, 0));
  const retained: ChatMessage[] = [];
  for (const row of rows) {
    if (remaining >= row.content.length) {
      retained.push(row);
      remaining -= row.content.length;
      continue;
    }
    const lookup = JSON.parse(row.content);
    const text: string = lookup.text;
    const limit = Math.floor(text.length * remaining / row.content.length);
    const cut = safeLineTextBoundary(text, limit);
    if (cut <= 0) break;
    const complete = text.lastIndexOf("\n", cut - 1) + 1;
    const prefix = text.slice(0, complete || cut);
    const endLine = lookup.startLine + countResultLines(prefix) - 1;
    retained.push({ role: "user", content: JSON.stringify({
      ...lookup, text: prefix, endLine, truncated: true,
      ...(complete ? { nextStartLine: endLine + 1 } : { partialLine: endLine }),
    }) });
    break;
  }
  return retained;
}

/** A blocked repeat creates no new receipt. Offer the linked original as passive
 * evidence for this decision only, without recording a model lookup or tool call. */
export function projectInterventionLookup(
  messages: readonly ChatMessage[], head: RoleCallLedgerHead, call: RoleCallFrame,
  checkpoint: SemanticCompactionCheckpoint, budget: ExecutionResultBudget,
  selected: readonly ChatMessage[],
) {
  for (const after of messages) {
    const binding = readOperationSupervisionEvidenceBinding(after);
    if (!binding) continue;
    assertOperationSupervisionEvidenceContext(binding, {
      requestId: head.state.requestId, call, sourceRevision: head.revision, consumer: "execution.decision",
    });
    // Only the verified closure can mint compacted references on a bound notice.
    const ids = new Set<string>();
    for (const { notice, evidence, originExecutionId } of JSON.parse(after.content).entries) {
      if (notice.stage === "intervention" && evidence.kind === "compacted_capability_result_reference" &&
          evidence.executionId === originExecutionId && evidence.scopeId === checkpoint.scopeId &&
          checkpoint.sourceDigests.some(row => row.sourceRef === evidence.sourceRef &&
            row.sourceFingerprint === evidence.sourceFingerprint)) ids.add(originExecutionId);
    }
    if (!ids.size) continue;
    const channels = head.state.capabilityExecutions.flatMap(row => {
      if (row.callId !== call.callId || row.status !== "settled" || !ids.has(row.executionId)) return [];
      const fields = readExecutionResultTextFields(row.exactResult);
      return fields.filter(({ text }, index) => text && fields.findIndex(field => field.text === text) === index)
        .map(({ field }) => ({ resultRef: resultRefFor(head.state.requestId, row), field }));
    });
    if (!channels.length) continue;
    // Share one ordinary retained-read allowance across all origins and text channels.
    const excerpts: ChatMessage[] = [];
    for (const channel of channels) {
      const result = readRetainedResultLines(head, call, budget,
        { ...channel, startLine: 0, endLine: Number.MAX_SAFE_INTEGER }, ids, channels.length);
      if (result.status !== "read") continue;
      excerpts.push({ role: "user", content: JSON.stringify({
        kind: "runtime_retained_result_lookup_v1", authority: "canonical_role_call_ledger",
        presenceEffect: "tool_evidence_only", ...result,
      }) });
    }
    if (excerpts.length) return {
      after,
      render(admitted: readonly ChatMessage[], fraction: number) {
        // Prior lookups may have been omitted for budget. Only subtract delivered lines.
        const visible = selected.filter(row => admitted.some(message =>
          message === row || (message.role === row.role && message.content === row.content)));
        const rows = distinctLookupMessages([...visible, ...excerpts]).slice(visible.length);
        return fitInterventionExcerpts(rows, fraction);
      },
    };
  }
}
