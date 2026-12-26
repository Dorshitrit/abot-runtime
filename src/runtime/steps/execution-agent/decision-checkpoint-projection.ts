import type { ChatMessage } from "../../../model-gateway/types.js";
import { planHistoricalEvidence } from "../../context/semantic-compaction/checkpoint-message.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionSource } from "../../context/semantic-compaction/contracts.js";
import type { OptionalProviderContextProjection } from "../../model/context-compaction-contracts.js";
import { planRetainedIndexRows } from "./result-range-manifest.js";
import { bindRetainedCheckpointIndex, type RetainedResultIndex } from "./retained-checkpoint-index.js";
import { EXECUTION_CAPABILITY_TOOL_NAME } from "./capability-result-context.js";
import type { createRequestedSourceExcerpts } from "./requested-source-excerpts.js";

/** Budget the retained result catalog, requested excerpts and history for an EA decision. */
export function createDecisionCheckpointProjection(
  requestId: string, callId: string, sources: readonly SemanticCompactionSource[],
  retainedIndex?: RetainedResultIndex,
  requestedExcerpts?: ReturnType<typeof createRequestedSourceExcerpts>,
) {
  const sourceFingerprints = new Map(sources.map(row => [row.sourceRef, row.sourceFingerprint]));
  const bound = new WeakMap<ChatMessage, SemanticCompactionCheckpoint>();
  function project(messages: readonly ChatMessage[], fixedBudget = false): OptionalProviderContextProjection | undefined {
    const index = messages.findIndex(message => bound.has(message));
    const catalogPosition = retainedIndex && !retainedIndex.passive ? messages.indexOf(retainedIndex.message) : -1;
    const catalog = catalogPosition >= 0 ? messages[catalogPosition] : undefined;
    // Raw records also compete for the window before the first compaction.
    if (index === -1) {
      const raw = catalog && planRetainedIndexRows(catalog);
      if (!raw) return;
      return { rowCount: raw.rowCount, render(count) {
        const view = [...messages];
        view[catalogPosition] = raw.render(count);
        return view;
      } };
    }
    const checkpoint = bound.get(messages[index]!)!;
    const summaryIndex = retainedIndex && bindRetainedCheckpointIndex(retainedIndex, checkpoint, sourceFingerprints, messages);
    const catalogRows = catalog && planRetainedIndexRows(catalog, summaryIndex?.message);
    const excerpts = requestedExcerpts?.(checkpoint, new Set(messages.flatMap(message =>
      message.role === "tool" && message.toolName === EXECUTION_CAPABILITY_TOOL_NAME ? [message.toolCallId] : []))) ?? [];
    const { completed, findings } = checkpoint.continuation;
    const history = completed.length || findings.length ? planHistoricalEvidence(messages[index]!) : undefined;
    if (!summaryIndex && !catalogRows && !excerpts.length && !history) return;
    const catalogCount = catalogRows?.rowCount ?? 0;
    const historyStart = catalogCount + excerpts.length;
    return {
      rowCount: historyStart + (history?.rowCount ?? 0),
      render(admitted) {
        const excerptCount = Math.min(excerpts.length, Math.max(0, admitted - catalogCount));
        let carrier = messages[index]!;
        // Fixed-cost measurement removes this exact carrier by identity and counts the displayed index.
        if (summaryIndex && !fixedBudget) carrier = summaryIndex.projectCarrier(carrier);
        if (history) carrier = history.render(carrier, Math.max(0, admitted - historyStart));
        if (!summaryIndex && !catalogRows && !excerptCount && carrier === messages[index]) return messages;
        const view = [...messages];
        view[index] = carrier;
        if (catalogRows) view[catalogPosition] = catalogRows.render(Math.min(admitted, catalogCount));
        if (summaryIndex && retainedIndex?.passive) view.push(summaryIndex.message);
        if (excerptCount) view.splice(index + 1, 0, { role: "user", content: JSON.stringify({
          kind: "runtime_requested_source_excerpts_v1", authority: "settled_tool_results",
          purpose: "Verbatim excerpts from covered results matching labels in the active request. Other details may be omitted.",
          presenceEffect: "passive_tool_evidence_not_user_intent", excerpts: excerpts.slice(0, excerptCount),
        }) });
        return view;
      },
    };
  }
  return {
    bindProviderCheckpoint(message: ChatMessage, checkpoint: SemanticCompactionCheckpoint) {
      if (checkpoint.requestId === requestId && checkpoint.callId === callId) bound.set(message, checkpoint);
    },
    projectOptionalProviderContext: (messages: readonly ChatMessage[]) => project(messages),
    projectFixedCheckpointEvidence(messages: readonly ChatMessage[]) {
      const projection = project(messages, true);
      return projection?.render(projection.rowCount) ?? messages;
    },
  };
}
