import type { ChatMessage } from "../../../model-gateway/types.js";
import type { SemanticCompactionCheckpoint } from "../../context/semantic-compaction/contracts.js";
import { excerptCheckpointEvidence } from "../../context/semantic-compaction/checkpoint-excerpt.js";

/** This message was minted by the compaction owner. Preserve its precise visible continuation and source bindings. */
export function projectOperationInputCheckpointExcerpts(
  message: ChatMessage, checkpoint: SemanticCompactionCheckpoint, sourceFingerprints: ReadonlyMap<string, string>,
) {
  const eligible = checkpoint.sourceDigests.map(row => sourceFingerprints.get(row.sourceRef) === row.sourceFingerprint &&
    excerptCheckpointEvidence(row.digest, 0) !== row.digest);
  if (!eligible.some(Boolean)) return;
  let record: { coveredSources?: SemanticCompactionCheckpoint["sourceDigests"] } | null;
  try { record = JSON.parse(message.content); } catch { return; }
  const visible = record?.coveredSources;
  if (!Array.isArray(visible) || visible.length !== checkpoint.sourceDigests.length || visible.some((row, index) => {
    const expected = checkpoint.sourceDigests[index]!;
    return !row || row.sourceRef !== expected.sourceRef || row.sourceFingerprint !== expected.sourceFingerprint || row.digest !== expected.digest;
  })) return;
  return {
    maximumCharacters: visible.reduce((maximum, row, index) => eligible[index] ? Math.max(maximum, row.digest.length) : maximum, 0),
    render(cap: number) {
      const coveredSources = visible.map((row, index) => eligible[index] ? { ...row, digest: excerptCheckpointEvidence(row.digest, cap) } : row);
      return { ...message, content: JSON.stringify({ ...record, coveredSources }) } as ChatMessage;
    },
  };
}
