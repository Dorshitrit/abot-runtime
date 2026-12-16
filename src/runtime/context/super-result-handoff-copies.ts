import { isRecord } from "../validation/strict-record.js";
import type { RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportContainsObservation } from "../orchestration/role-calls/worker-report-binding.js";
import { projectCompactionSourceInput } from "./compaction-source-input.js";
import type { SemanticCompactionDigest, SemanticCompactionSource } from "./semantic-compaction/contracts.js";

export type HandoffRow = Record<string, unknown>;
export type VisibleHandoffDigests = ReadonlyMap<string, SemanticCompactionDigest & { resultRef: string }>;

export function mapHandoffRows(row: HandoffRow, field: string, project: (row: HandoffRow) => HandoffRow): HandoffRow {
  const original = row[field];
  if (!Array.isArray(original)) return row;
  const next = original.map(value => isRecord(value) ? project(value) : value);
  return next.some((value, i) => value !== original[i]) ? { ...row, [field]: next } : row;
}

/** Preserve the Worker's judgment and all distinct evidence. The checkpoint
 * already assigns a separate digest to an exact observation in this batch. */
export function referenceReportObservations(
  row: HandoffRow, result: RoleCallResult, batch: ReadonlyMap<string, SemanticCompactionSource>,
): HandoffRow {
  const report = JSON.parse(result.summary);
  const tools = report.evidence.requestToolResults;
  if (!isRecord(tools)) return row;
  const projected = mapHandoffRows(tools, "results", entry => {
    if (typeof entry.executionId !== "string") return entry;
    const source = batch.get(entry.executionId);
    if (!source || !workerReportContainsObservation(result, entry)) return entry;
    if (projectCompactionSourceInput(source).content !== JSON.stringify(entry)) return entry;
    return { executionId: entry.executionId, callId: entry.callId, sourceFingerprint: source.sourceFingerprint };
  });
  if (projected === tools) return row;
  const evidence = { ...report.evidence, requestToolResults: projected };
  return { ...row, summary: JSON.stringify({ ...report, evidence }) };
}

/** Only elide an exact copy whose text is in a selected summary in this same envelope. */
export function referenceHandoffDigestCopies(
  row: HandoffRow, visible: VisibleHandoffDigests, hasWorkerReport: boolean,
): HandoffRow {
  const reference = (entry: HandoffRow) => {
    const owner = typeof entry.sourceRef === "string" && visible.get(entry.sourceRef);
    if (!owner || owner.sourceFingerprint !== entry.sourceFingerprint || owner.digest !== entry.digest) return entry;
    const { digest: _text, ...identity } = entry;
    return { ...identity, digestReference: { resultRef: owner.resultRef, field: "summary" } };
  };
  const projectCheckpoint = (checkpoint: HandoffRow) => mapHandoffRows(checkpoint, "sourceDigests", reference);
  const projectDependency = (dependency: HandoffRow) => mapHandoffRows(dependency, "semanticCheckpoints", projectCheckpoint);
  const rendered = projectDependency(row);
  if (!hasWorkerReport || typeof row.summary !== "string") return rendered;
  // The caller established that these bytes come from a runtime-assembled Worker report.
  const report = JSON.parse(row.summary);
  const evidence = report.evidence;
  let next = mapHandoffRows(evidence, "dependencyResults", projectDependency);
  next = mapHandoffRows(next, "checkpoints", projectCheckpoint);
  const tools = evidence.requestToolResults;
  if (isRecord(tools) && isRecord(tools.semanticCheckpoint)) {
    const checkpoint = mapHandoffRows(tools.semanticCheckpoint, "coveredSources", reference);
    if (checkpoint !== tools.semanticCheckpoint) next = { ...next, requestToolResults: { ...tools, semanticCheckpoint: checkpoint } };
  }
  return next === evidence ? rendered : { ...rendered, summary: JSON.stringify({ ...report, evidence: next }) };
}
