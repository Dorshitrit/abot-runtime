import { projectCompactionSourceInput } from "../compaction-source-input.js";
import { excerptCheckpointEvidence, fitCheckpointEvidenceExcerpts } from "../semantic-compaction/checkpoint-excerpt.js";
import type { SemanticCompactionCandidate, SemanticCompactionSource } from "../semantic-compaction/contracts.js";
import { superFoldedDigestHeader } from "./source-fold.js";

const retainedPrefix = "Retained source (verbatim):\n";
const retainedSuffix = "\nEnd of retained source.";
const sourceExcerptLabel = "Source excerpt:\n";
const digestExcerptLabel = "Digest excerpt:\n";

/** Keep the source identities and handoff; only explicitly labeled, source-bound evidence may shrink. */
export function fitSuperCheckpointExcerpts(
  candidate: SemanticCompactionCandidate, sources: readonly SemanticCompactionSource[],
  admits: (checkpoint: SemanticCompactionCandidate) => Promise<boolean>,
) {
  return fitCheckpointEvidenceExcerpts(candidate, (row, index, maximumCharacters) => {
    const original = sources[index];
    if (original?.sourceRef !== row.sourceRef || original.sourceFingerprint !== row.sourceFingerprint)
      throw new Error("context_compaction_source_identity_conflict");
    if (row.digest.length <= maximumCharacters) return row.digest;
    const source = projectCompactionSourceInput(original);
    const header = superFoldedDigestHeader(source);
    const retained = row.digest === retainedPrefix + source.content + retainedSuffix;
    const content = retained ? source.content : row.digest.startsWith(header) ? row.digest.slice(header.length) : row.digest;
    const priorLabel = !retained && row.digest.startsWith(header) && content.endsWith(" […]")
      ? [sourceExcerptLabel, digestExcerptLabel].find(label => content.startsWith(label)) : undefined;
    const body = priorLabel ? content.slice(priorLabel.length) : content;
    const label = retained ? sourceExcerptLabel : priorLabel ?? digestExcerptLabel;
    const excerpt = excerptCheckpointEvidence(body, Math.max(0, maximumCharacters - header.length - label.length));
    const digest = header + label + excerpt;
    return excerpt !== body && digest.length < row.digest.length ? digest : row.digest;
  }, admits);
}
