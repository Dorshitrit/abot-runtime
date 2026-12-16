import {
  findReferenceListPath,
  type EvidenceValuePath,
} from "../../context/exact-evidence-match.js";
import { projectCompactedCapabilityResultReceipt } from "../../context/compacted-capability-result-receipt.js";
import { omitRepresentedExecutionOutputPreview } from "../../context/execution-result-window.js";
import type { AuditorCapabilityEvidence } from "./contracts.js";
import type { ExecutionCompactedSource } from "../../context/execution-compacted-evidence.js";

export type AuditorEvidenceRepresentation =
  | (AuditorCapabilityEvidence & Readonly<{
      representedFields?: Readonly<{ references: EvidenceValuePath }>;
      compactedSourceEvidence?: never;
    }>)
  | (Omit<AuditorCapabilityEvidence, "adapterResult"> & Readonly<{
      adapterResult?: never;
      summary?: string;
      compactedSourceEvidence: ExecutionCompactedSource & Readonly<{
        kind: "runtime_compacted_source_evidence_v1";
        authority: "passive_reference_only";
        omissionMeaning: "summarized_detail_not_proven_absent";
      }>;
    }>);

/** Only reference metadata can also be present in the adapter's own envelope. */
export function projectAuditorEvidenceRepresentation(
  evidence: AuditorCapabilityEvidence,
  compactedSource?: ExecutionCompactedSource,
): AuditorEvidenceRepresentation {
  if (compactedSource?.executionId === evidence.executionId) {
    const receipt = projectCompactedCapabilityResultReceipt(evidence);
    return Object.freeze({
      ...receipt,
      compactedSourceEvidence: Object.freeze({
        ...compactedSource,
        kind: "runtime_compacted_source_evidence_v1" as const,
        authority: "passive_reference_only" as const,
        omissionMeaning: "summarized_detail_not_proven_absent" as const,
      }),
    });
  }
  const adapterResult = omitRepresentedExecutionOutputPreview(evidence.adapterResult);
  const path = evidence.references && findReferenceListPath(adapterResult, evidence.references);
  if (!path) return Object.freeze({ ...evidence, adapterResult });
  const { references: _references, ...receipt } = evidence;
  return Object.freeze({
    ...receipt,
    adapterResult,
    representedFields: Object.freeze({ references: path }),
  });
}
