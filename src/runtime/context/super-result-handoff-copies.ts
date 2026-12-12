import { isRecord } from "../validation/strict-record.js";
import type { SemanticCompactionDigest } from "./semantic-compaction/contracts.js";

export type HandoffRow = Record<string, unknown>;
export type VisibleHandoffDigests = ReadonlyMap<string, SemanticCompactionDigest & { resultRef: string }>;

export function mapHandoffRows(row: HandoffRow, field: string, project: (row: HandoffRow) => HandoffRow): HandoffRow {
  const original = row[field];
  if (!Array.isArray(original)) return row;
  const next = original.map(value => isRecord(value) ? project(value) : value);
  return next.some((value, i) => value !== original[i]) ? { ...row, [field]: next } : row;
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
