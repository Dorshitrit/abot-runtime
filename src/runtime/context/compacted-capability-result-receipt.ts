import { isValidResultSummary, type ResultContent } from "../../capabilities/result-content.js";
import type { CapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import type { RequestToolResult } from "./request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint, type SemanticCompactionSource } from "./semantic-compaction/contracts.js";

/** Only a verified digest may replace source bodies. Retain independent brief evidence. */
export function projectCompactedCapabilityResultReceipt<
  T extends {
    readonly adapterResult?: CapabilityAdapterResult;
    readonly assessment?: Readonly<ResultContent>;
  },
>(result: T) {
  const { adapterResult, assessment, ...receipt } = result;
  const producer = adapterResult?.kind === "registered_tool_execution_result_v1"
    ? adapterResult.result : undefined;
  const brief = assessment?.summary ?? assessment?.content;
  return Object.freeze({
    ...receipt,
    ...(producer?.summary ? { summary: producer.summary } : {}),
    ...(producer?.change?.summary
      ? { change: { content: producer.change.summary } }
      : {}),
    ...(brief && isValidResultSummary(brief)
      ? { assessment: { content: brief } }
      : {}),
  });
}

/** A checkpoint can be projected repeatedly. Only the owning call may recover text from its verified source. */
export function projectCheckpointCapabilityReceipt(
  row: Record<string, unknown>,
  ownerCallId: string,
  source: SemanticCompactionSource | undefined,
  sourceFingerprint: string,
) {
  const { sourceFingerprint: previous, ...visible } = row;
  if (
    source?.sourceFingerprint === sourceFingerprint &&
    row.callId === ownerCallId && !row.summaryProjection &&
    (row.adapterResult || previous === sourceFingerprint) &&
    createSemanticCompactionSha256Fingerprint(source.content) === sourceFingerprint
  ) {
    const original: RequestToolResult = JSON.parse(source.content);
    if (original?.executionId === row.executionId && original.callId === ownerCallId && original.adapterResult) {
      // Preserve the caller's visible metadata. Never restore hidden accepted actions or target references.
      const { adapterResult: _adapter, assessment: _assessment, summary: _summary, change: _change, ...metadata } = visible;
      return Object.freeze({
        ...metadata,
        ...projectCompactedCapabilityResultReceipt({
          adapterResult: original.adapterResult,
          assessment: original.assessment,
        }),
        sourceFingerprint,
      });
    }
  }
  return Object.freeze({
    ...projectCompactedCapabilityResultReceipt(visible as RequestToolResult),
    sourceFingerprint,
  });
}
