import { visibleStoredReceipt } from "../orchestration/role-calls/legacy-result-receipt.js";
import { visibleChildResultMessage } from "./child-own-execution-closing.js";
import { normalizeCapabilityAdapterResult } from "../orchestration/capability-adapters/result.js";
import { createCapabilityResultCompactionSource } from "./capability-result-compaction-source.js";
import { projectVisibleExecutionEvidence } from "./execution-result-window.js";
import type { RequestToolResult } from "./request-tool-results.js";
import { readStoredSourceMessage } from "./semantic-compaction/super-source-message.js";
import {
  createSemanticCompactionSha256Fingerprint,
  type SemanticCompactionSource,
} from "./semantic-compaction/contracts.js";

/** Applies the source owner's narrower view first, then the shared event-preview projection. */
export function projectOwnedCompactionSourceInput(
  source: SemanticCompactionSource,
  projectOwnerInput: ((source: SemanticCompactionSource) => SemanticCompactionSource) | undefined,
): SemanticCompactionSource {
  return projectCompactionSourceInput(projectOwnerInput?.(source) ?? source);
}

/** A transient compactor input; the caller retains the original stored identity. */
export function projectCompactionSourceInput(
  source: SemanticCompactionSource,
): SemanticCompactionSource {
  if (
    createSemanticCompactionSha256Fingerprint(source.content) !==
    source.sourceFingerprint
  )
    throw new Error("context_compaction_source_content_mismatch");
  const content =
    projectStoredChildInput(source) ??
    projectStoredSupervisorReceiptInput(source) ??
    projectReceiptInput(source) ??
    projectSupervisionSourceInput(source);
  if (content === undefined) return source;
  return Object.freeze({
    sourceRef: source.sourceRef,
    sourceFingerprint: createSemanticCompactionSha256Fingerprint(content),
    content,
  });
}

function projectStoredChildInput(source: SemanticCompactionSource): string | undefined {
  if (!source.sourceRef.startsWith("child-result:") || !source.content.includes("succeededMutationCount")) return;
  const message = readStoredSourceMessage(source);
  const visible = visibleChildResultMessage(message);
  return visible === message ? undefined : JSON.stringify(visible);
}

function projectStoredSupervisorReceiptInput(source: SemanticCompactionSource): string | undefined {
  if (!source.sourceRef.startsWith("supervisor-receipt:")) return undefined;
  let record: Record<string, unknown> | undefined;
  try { record = readRecord(JSON.parse(source.content)); } catch { return undefined; }
  if (record?.kind !== "runtime_supervisor_tool_receipt_source_v1") return undefined;
  const receipt = readRecord(record.receipt);
  if (!receipt || !Object.hasOwn(receipt, "observedEffect")) return undefined;
  return JSON.stringify({ ...record, receipt: visibleStoredReceipt(receipt) });
}

function projectReceiptInput(
  source: SemanticCompactionSource,
): string | undefined {
  const receipt = readCanonicalReceipt(source);
  if (!receipt) return undefined;
  const singleCopy = projectVisibleExecutionEvidence(visibleStoredReceipt(receipt));
  if (singleCopy === receipt) return undefined;
  return JSON.stringify(singleCopy);
}

function readCanonicalReceipt(
  source: SemanticCompactionSource,
): RequestToolResult | undefined {
  let value: unknown;
  try {
    value = JSON.parse(source.content);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  const record = value as Record<string, unknown>;
  if (!hasCapabilitySourceReference(record.executionId, source.sourceRef))
    return undefined;
  const adapter = normalizeCapabilityAdapterResult(record.adapterResult);
  if (!adapter.ok) return undefined;
  const receipt = value as RequestToolResult;
  if (createCapabilityResultCompactionSource(receipt).content !== source.content)
    return undefined;
  return receipt;
}

function hasCapabilitySourceReference(
  executionId: unknown,
  sourceRef: string,
): boolean {
  if (typeof executionId !== "string" || !executionId) return false;
  if (sourceRef === executionId) return true;
  // The existing payload scanner owns this explicit source identity.
  return sourceRef === `payload-result:${executionId}`;
}

function projectSupervisionSourceInput(
  source: SemanticCompactionSource,
): string | undefined {
  let message: ReturnType<typeof readStoredSourceMessage>;
  let record: Record<string, unknown> | undefined;
  try {
    message = readStoredSourceMessage(source);
    record = readRecord(JSON.parse(message.content));
  } catch {
    return undefined;
  }
  if (
    source.sourceRef !==
    `operation-supervision-evidence:${createSemanticCompactionSha256Fingerprint(message.content).slice(7)}`
  )
    return undefined;
  if (record?.kind !== "runtime_operation_supervision_evidence_v1")
    return undefined;
  if (record.authority !== "canonical_role_call_ledger") return undefined;
  if (!Array.isArray(record.entries)) return undefined;
  const originalEntries = record.entries;
  const entries = originalEntries.map(projectSupervisionEntryInput);
  if (entries.every((entry, index) => entry === originalEntries[index]))
    return undefined;
  return JSON.stringify({
    ...message,
    content: JSON.stringify({ ...record, entries }),
  });
}

function projectSupervisionEntryInput(value: unknown): unknown {
  const entry = readRecord(value);
  if (!entry) return value;
  const evidence = readRecord(entry.evidence);
  if (!evidence) return value;
  if (!isEmbeddedSupervisionResult(evidence.kind)) return value;
  const receipt = readRecord(evidence.receipt);
  if (!receipt) return value;
  if (entry.originExecutionId !== receipt.executionId) return value;
  const content = JSON.stringify({
    ...receipt,
    adapterResult: evidence.adapterResult,
  });
  const candidate = readCanonicalReceipt({
    sourceRef:
      typeof receipt.executionId === "string" ? receipt.executionId : "",
    sourceFingerprint: createSemanticCompactionSha256Fingerprint(content),
    content,
  });
  if (!candidate) return value;
  const projected = projectVisibleExecutionEvidence(visibleStoredReceipt(candidate));
  if (projected === candidate) return value;
  const { adapterResult, ...singleCopy } = projected;
  return { ...entry, evidence: { ...evidence, adapterResult, receipt: singleCopy } };
}

function isEmbeddedSupervisionResult(kind: unknown): boolean {
  return (
    kind === "embedded_exact_result" ||
    kind === "embedded_cross_call_exact_result"
  );
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return undefined;
  return value as Record<string, unknown>;
}
