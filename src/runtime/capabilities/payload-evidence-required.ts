/** An author requests further evidence before preparing an accepted mutation. */
export const PAYLOAD_EVIDENCE_REQUIRED = "payload_author_evidence_required";

export class PayloadEvidenceRequiredError extends Error {
  readonly code = PAYLOAD_EVIDENCE_REQUIRED;

  constructor(reason: string) {
    super(reason);
    this.name = "PayloadEvidenceRequiredError";
  }
}
