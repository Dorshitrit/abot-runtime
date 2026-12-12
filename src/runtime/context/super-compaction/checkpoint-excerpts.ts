import type { SuperCompactionSourcePlan } from "./checkpoint-budget.js";
import { excerptCheckpointEvidence, fitCheckpointEvidenceExcerpts } from "../semantic-compaction/checkpoint-excerpt.js";
import type { SemanticCompactionCandidate } from "../semantic-compaction/contracts.js";
import { superFoldedDigestHeader } from "./source-fold.js";

export const RETAINED_PREFIX = "Retained source (verbatim):\n";
export const RETAINED_SUFFIX = "\nEnd of retained source.";
const sourceExcerptLabel = "Source excerpt:\n";
const digestExcerptLabel = "Digest excerpt:\n";

/** Keep the source identities and handoff; only explicitly labeled, source-bound evidence may shrink. */
export function fitSuperCheckpointExcerpts(
  candidate: SemanticCompactionCandidate,
  sourcePlans: readonly Pick<SuperCompactionSourcePlan, "source" | "modelInput">[],
  admits: (checkpoint: SemanticCompactionCandidate) => Promise<boolean>,
) {
  return fitCheckpointEvidenceExcerpts(candidate, (row, index, maximumCharacters) => {
    const plan = sourcePlans[index];
    if (plan?.source.sourceRef !== row.sourceRef || plan.source.sourceFingerprint !== row.sourceFingerprint)
      throw new Error("context_compaction_source_identity_conflict");
    if (row.digest.length <= maximumCharacters) return row.digest;
    const source = plan.modelInput;
    const header = superFoldedDigestHeader(source);
    const retained = row.digest === RETAINED_PREFIX + source.content + RETAINED_SUFFIX;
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
