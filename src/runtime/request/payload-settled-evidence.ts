import { projectVisibleExecutionEvidence } from "../context/execution-result-window.js";
import {
  createSemanticCompactionSha256Fingerprint,
  type SemanticCompactionSource,
} from "../context/semantic-compaction/contracts.js";
import type { projectExecutionPayloadCompactedEvidence } from "./execution-payload-compacted-evidence.js";

export type PayloadSettledResult = ReturnType<
  typeof projectExecutionPayloadCompactedEvidence
>["results"][number];

/** A changed display keeps its exact source. Covered receipts already have a verified digest. */
export function projectPayloadSettledEvidence<Presented = PayloadSettledResult>(
  results: readonly PayloadSettledResult[],
  present?: (result: PayloadSettledResult) => Presented,
) {
  const resultSourceOverrides: SemanticCompactionSource[] = [];
  const projected = results.map((result) => {
    const receipt = "adapterResult" in result ? projectVisibleExecutionEvidence(result) : result;
    const displayed = present ? present(receipt) : receipt;
    if (displayed === result || !("adapterResult" in result)) return displayed;
    const content = JSON.stringify(result);
    resultSourceOverrides.push(Object.freeze({
      sourceRef: `payload-result:${result.executionId}`,
      sourceFingerprint: createSemanticCompactionSha256Fingerprint(content),
      content,
    }));
    return displayed;
  });
  return Object.freeze({
    results: Object.freeze(projected),
    resultSourceOverrides: Object.freeze(resultSourceOverrides),
  });
}
