import { createSemanticCompactionSha256Fingerprint as fingerprint } from "./semantic-compaction/contracts.js";
import type { RequestToolResult } from "./request-tool-results.js";

/**
 * Only a later, identical receipt in the same call can stand in for an earlier one.
 * The same action can return different bytes, and parallel actions have no causal order.
 */
export function projectCurrentRequestToolResults(
  results: readonly RequestToolResult[],
): RequestToolResult[] {
  const latest = new Map<string, RequestToolResult>();
  const projected = [...results];
  for (let index = results.length - 1; index >= 0; index -= 1) {
    const result = results[index]!;
    if (result.outcome !== "succeeded" || !result.adapterResult || !result.references?.length) continue;
    const { executionId: _id, invocationAttempt, acceptedAction, ...evidence } = result;
    // Keep a digest in the map rather than retaining another copy of every tool body.
    const key = fingerprint(JSON.stringify([evidence, acceptedAction?.controls, acceptedAction?.workingDirectory]));
    const duplicate = latest.get(key);
    if (!duplicate) {
      latest.set(key, result);
      continue;
    }
    if (duplicate.invocationAttempt === invocationAttempt) continue;
    const { assessment: _assessment, adapterResult: _adapter, ...receipt } = result;
    projected[index] = Object.freeze({
      ...receipt,
      summary: "Identical result available in a later execution.",
      summaryProjection: "superseded_target_evidence" as const,
      supersededByExecutionIds: Object.freeze([duplicate.executionId]),
    });
  }
  return projected;
}
