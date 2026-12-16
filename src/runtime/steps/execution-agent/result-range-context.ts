import type { ChatMessage } from "../../../model-gateway/types.js";
import type { SemanticCompactionCheckpoint } from "../../context/semantic-compaction/contracts.js";
import { assessRequestMessagesBudget } from "../../context/request-context-budget.js";
import type { RequestContextBudget } from "../../context/request-context-contracts.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import { projectExecutionResultBudget, resolveExecutionResultBudget } from "./capability-result-budget.js";
import type { ExecutionAgentDecision } from "./contracts.js";
import { searchRetainedSummaryRefs } from "./retained-checkpoint-index.js";
import { evidenceInventory, recordEvidenceSelection, selectedEvidence } from "./evidence-lifecycle.js";
import { resultSelection } from "./result-range-contract.js";
import { buildRetainedRangeManifest } from "./result-range-manifest.js";
import { sourceNotes } from "./run-notes.js";
import {
  listRetainedResultRanges, readRetainedResultLines, searchRetainedResultText, type RetainedLookupResult,
} from "./result-range-source.js";

type Lookup = Extract<ExecutionAgentDecision, { action: "read_result_lines" | "search_result_text" }>;

function lookupRefs(result: RetainedLookupResult): readonly string[] {
  if (result.status === "read") return [result.resultRef];
  if (result.status !== "searched") return [];
  return [...new Set([...result.matches, ...result.sources].map(row => row.resultRef))];
}

export function selectRetainedResultView(
  request: RequestExecutionSeed, call: RoleCallFrame, version: number, decision: Lookup, head: RoleCallLedgerHead, catalog?: ChatMessage,
) {
  const selection = resultSelection(decision);
  recordEvidenceSelection(request, head, call, version, JSON.stringify(selection), compacted => {
    const budget = resolveExecutionResultBudget(request);
    const result = decision.action === "search_result_text" ? searchRetainedResultText(head, call, budget, decision, compacted)
      : readRetainedResultLines(head, call, budget, decision, compacted);
    const summaries = decision.action === "search_result_text" ? searchRetainedSummaryRefs(catalog, decision.query) : undefined;
    const summaryRefs = summaries?.resultRefs ?? [];
    const message: ChatMessage = { role: "user", content: JSON.stringify({
      kind: "runtime_retained_result_lookup_v1", authority: "canonical_role_call_ledger",
      presenceEffect: "tool_evidence_only", selection, ...result,
      ...(summaryRefs.length ? { checkpointSummaryMatches: summaries?.matches ?? summaryRefs } : {}),
      ...(summaries?.truncated ? { moreCheckpointSummaryMatches: true } : {}),
    }) };
    // An empty search is evidence too. Its truncation metadata distinguishes omitted matches from no matches.
    return { message, refs: [...new Set([...lookupRefs(result), ...summaryRefs])],
      completed: result.status === "read" || result.status === "searched" };
  });
}

export function projectRetainedResultOffer(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number, budget: RequestContextBudget,
  consumer: "decision" | "response" = "decision",
  covered?: { ids: ReadonlySet<string>; checkpoint: SemanticCompactionCheckpoint },
) {
  const inventory = evidenceInventory(request, head, call, version, consumer, covered);
  if (!inventory) return;
  const { compacted, mayRead, refs } = inventory;
  const resultBudget = projectExecutionResultBudget(budget);
  const clipped = listRetainedResultRanges(head, call, resultBudget);
  if (!clipped.length && !compacted?.ids.size) return;
  const sources = compacted ? listRetainedResultRanges(head, call, resultBudget, compacted.ids) : clipped;
  // Search reaches every readable receipt, including those omitted from a small catalog.
  const searchable = new Set(sources.filter(row => compacted?.ids.has(row.executionId)).map(row => row.executionId));
  // Number the entire checkpoint before selecting receipts, just like the source title index.
  const sourceIds = compacted?.checkpoint && new Map(sourceNotes(compacted.checkpoint, searchable)
    .map(row => [row.executionId, row.id]));
  const { availableInputTokens } = assessRequestMessagesBudget({ messages: [], budget }).budget;
  const original = buildRetainedRangeManifest(clipped, availableInputTokens, budget.tokenEstimation, refs, { sourceIds });
  // Adding lookup must not move existing checkpoint digests into a partial catalog.
  const offer = sources.length === clipped.length ? original : buildRetainedRangeManifest(
    sources, availableInputTokens, budget.tokenEstimation, refs, { sourceIds, digestSources: original?.hidesSources ? clipped : [] },
  );
  if (!offer) return;
  return { ...offer, mayRead, searchable: mayRead ? searchable : undefined };
}

export function projectLookupEvidence(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number, consumer: "decision" | "response",
) {
  const view = selectedEvidence(request, head, call, version, consumer);
  return consumer === "decision" && view.latest
    ? { ...view, latest: decisionEvidence(view.latest, !!view.replay) } : view;
}

/** Navigation applies to the delivered selection only. An older excerpt can be
 * split for deduplication or shortened again by a writer's own input budget. */
function decisionEvidence(message: ChatMessage, replay: boolean): ChatMessage {
  const result = JSON.parse(message.content) as RetainedLookupResult;
  const clipped = result.status === "read" && result.truncated;
  if (!clipped && !replay) return message;
  return { role: "user", content: JSON.stringify({ ...result,
    ...(clipped && (result.text.endsWith("\n") ? { nextStartLine: result.endLine + 1 } : { partialLine: result.endLine })),
    ...(replay && { alreadyDelivered: true }),
  }) };
}
