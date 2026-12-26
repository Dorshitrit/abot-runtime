import { isDeepStrictEqual } from "node:util";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportResultFingerprint } from "../orchestration/role-calls/worker-report-binding.js";
import { isRecord } from "../validation/strict-record.js";
import { projectSelectedDependencyObservations } from "./super-dependency-observation-lineage.js";
import { mapHandoffRows, type HandoffRow } from "./super-result-handoff-copies.js";

/** One admitted assignment at a time. A report can repeat an earlier producer's
 * evidence even when it references that producer's summary only once. */
export function createNestedObservationProjection(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  assignment: HandoffRow,
  results: ReadonlyMap<string, RoleCallResult>,
) {
  if (call.roleId !== "worker" || call.status !== "active" || head.state.activeCallId !== call.callId ||
      (assignment.kind !== "runtime_worker_assignment" && assignment.kind !== "runtime_worker_capability_execution_assignment") ||
      assignment.callId !== call.callId || assignment.invocationAttempt !== call.activationCount ||
      assignment.parentCallId !== call.parentCallId || assignment.depth !== call.depth ||
      !Array.isArray(assignment.dependencyResults)) return;

  const direct = new Map<string, HandoffRow[]>();
  for (const row of assignment.dependencyResults) {
    if (!isRecord(row) || typeof row.resultRef !== "string" || !call.dependencyResultRefs.includes(row.resultRef) ||
        !Array.isArray(row.observations) || !row.observations.length || row.summaryProjection !== undefined) continue;
    const producer = results.get(row.resultRef);
    if (!producer || producer.producerCallId !== row.producerCallId || producer.roleId !== row.roleId ||
        producer.outcome !== row.outcome || producer.summary !== row.summary) continue;
    direct.set(row.resultRef, row.observations.filter(isRecord));
  }
  if (!direct.size) return;

  // Compare decoded JSON values. Object key order is immaterial, but every
  // character inside a string (including the final newline) is evidence.
  const verified = new Map<string, ReadonlyMap<string, unknown>>();
  function visibleCopies(ref: string, rows: readonly HandoffRow[]) {
    const cached = verified.get(ref);
    if (cached) return cached;
    const copies = new Map<string, unknown>();
    for (const observation of projectSelectedDependencyObservations(head, call, ref)) {
      if (!observation.adapterResult) continue;
      const visible = rows.find(row => row.executionId === observation.executionId);
      if (visible && isDeepStrictEqual(visible, JSON.parse(JSON.stringify(observation))))
        copies.set(observation.executionId, visible);
    }
    verified.set(ref, copies);
    return copies;
  }

  // Only invoked for a complete bound report. Keep its summaryReference, all
  // other evidence and the original stored report for subsequent projections.
  return (evidence: HandoffRow, report: RoleCallResult) => mapHandoffRows(evidence, "dependencyResults", row => {
    const ref = row.resultRef;
    const pointer = row.summaryReference;
    if (typeof ref !== "string" || !Array.isArray(row.observations) || !isRecord(pointer) ||
        pointer.kind !== "worker_result_summary" || pointer.resultRef !== ref ||
        pointer.producerCallId !== row.producerCallId) return row;
    const producer = results.get(ref);
    const rows = direct.get(ref);
    if (!rows || !producer || producer.producerCallId !== row.producerCallId || producer.roleId !== row.roleId ||
        producer.outcome !== row.outcome || workerReportResultFingerprint(producer) !== pointer.summaryFingerprint ||
        !report.workerReportBinding?.dependencies.some(binding => binding.resultRef === ref &&
          binding.producerCallId === row.producerCallId && binding.summaryFingerprint === pointer.summaryFingerprint)) return row;
    const copies = visibleCopies(ref, rows);
    const remaining = row.observations.filter(value => !isRecord(value) || typeof value.executionId !== "string" ||
      !isDeepStrictEqual(copies.get(value.executionId), value));
    if (remaining.length === row.observations.length) return row;
    const { observations: _copies, ...rest } = row;
    return remaining.length ? { ...rest, observations: remaining } : rest;
  });
}
