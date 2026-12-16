import {
  assertSuperWorkerCompactionSidecarBinding,
  readSuperWorkerCompactionSidecar,
} from "../../context/super-worker-compaction-sidecar.js";
import type { RoleCallResult } from "../../orchestration/role-calls/contracts.js";
import { workerReportContainsObservation, workerReportResultFingerprint } from "../../orchestration/role-calls/worker-report-binding.js";
import { resolveWorkerReportDependencies } from "../../orchestration/role-calls/worker-report-lineage.js";
import type { WorkerResultAuthorSource } from "./contracts.js";

type VisibleResult = Record<string, unknown>;

/** Replace only an admitted, byte-identical ledger summary. Checkpoint bodies,
 * omission metadata and observations keep their independently admitted views. */
export function createWorkerReportDependencyProjector(source: WorkerResultAuthorSource) {
  const sidecar = readSuperWorkerCompactionSidecar(source.requestToolResults);
  if (!sidecar) return (row: VisibleResult) => row;
  const { state } = sidecar.head;
  assertSuperWorkerCompactionSidecarBinding(sidecar, {
    requestId: state.requestId,
    callId: source.callId,
    sourceRevision: source.requestToolResults.sourceRevision,
  });
  const producer = state.calls.find((call) => call.callId === source.callId);
  const selected = new Set(producer?.dependencyResultRefs);
  const results = new Map(state.results.map((result) => [result.resultRef, result]));
  return (row: VisibleResult): VisibleResult => {
    const ref = row.resultRef;
    if (typeof ref !== "string" || !selected.has(ref))
      throw new Error("worker_execution_report_dependency_unselected");
    const result = results.get(ref);
    if (!result || result.producerCallId !== row.producerCallId)
      throw new Error("worker_execution_report_dependency_binding_invalid");
    const fullReports: RoleCallResult[] = [];
    // The result already owns its immutable receipt. Never nest the receipt
    // (including the producer's own lineage) in the next Worker's report.
    const { receipt: _receipt, ...admitted } = row;
    const projected = referenceVisibleSummary(admitted, result, fullReports);
    if (row.inheritedReportEvidence !== undefined) {
      const inherited = resolveWorkerReportDependencies(state, [result]);
      projected.inheritedReportEvidence = projectInheritedViews(row.inheritedReportEvidence, inherited, fullReports);
    }
    return omitRepresentedObservations(projected, fullReports);
  };
}

function projectInheritedViews(value: unknown, authorized: readonly RoleCallResult[], fullReports: RoleCallResult[]): VisibleResult[] {
  if (!Array.isArray(value)) throw new Error("worker_execution_report_inherited_evidence_invalid");
  const byRef = new Map(authorized.map((result) => [result.resultRef, result]));
  return value.map((row: unknown) => {
    if (!row || typeof row !== "object" || !("resultRef" in row) || typeof row.resultRef !== "string")
      throw new Error("worker_execution_report_inherited_evidence_invalid");
    const result = byRef.get(row.resultRef);
    if (!result || !("producerCallId" in row) || row.producerCallId !== result.producerCallId)
      throw new Error("worker_execution_report_inherited_evidence_invalid");
    const visible = row as VisibleResult;
    const evidence = {
      resultRef: result.resultRef, producerCallId: result.producerCallId, roleId: result.roleId,
      outcome: result.outcome, summary: visible.summary,
      ...(visible.summaryProjection !== undefined ? { summaryProjection: visible.summaryProjection } : {}),
    };
    return referenceVisibleSummary(evidence, result, fullReports);
  });
}

function referenceVisibleSummary(row: VisibleResult, result: RoleCallResult, fullReports: RoleCallResult[]): VisibleResult {
  if (row.summaryProjection !== undefined || row.summary !== result.summary) return row;
  fullReports.push(result);
  const { summary: _summary, ...metadata } = row;
  return {
    ...metadata,
    summaryReference: {
      kind: "worker_result_summary",
      resultRef: result.resultRef,
      producerCallId: result.producerCallId,
      summaryFingerprint: workerReportResultFingerprint(result),
    },
  };
}

function omitRepresentedObservations(row: VisibleResult, fullReports: readonly RoleCallResult[]): VisibleResult {
  if (!Array.isArray(row.observations) || fullReports.length === 0) return row;
  const remaining = row.observations.filter((observation: unknown) =>
    !fullReports.some((owner) => workerReportContainsObservation(owner, observation)));
  if (remaining.length === row.observations.length) return row;
  const { observations: _observations, ...metadata } = row;
  return remaining.length ? { ...metadata, observations: remaining } : metadata;
}
