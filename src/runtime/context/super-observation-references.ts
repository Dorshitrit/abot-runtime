import { isDeepStrictEqual } from "node:util";
import type { RoleCallFrame, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportContainsObservation } from "../orchestration/role-calls/worker-report-binding.js";
import { projectRoleCallWorkResultLineage } from "../orchestration/role-calls/work-result-lineage.js";
import { isRecord } from "../validation/strict-record.js";
import { projectSelectedDependencyObservations } from "./super-dependency-observation-lineage.js";
import type { HandoffBinding } from "./super-handoff-binding.js";
import type { HandoffRow as Row } from "./super-result-handoff-copies.js";

type Visit = (observation: Row, address: Row) => void;

/** Only the producer's own visible observations qualify. A dependency may
 * also carry receipts for earlier Workers or a compacted checkpoint. */
export function visitDependencyReports(packet: Row, binding: HandoffBinding, visit: Visit): void {
  const { call, head } = binding.batch;
  const rows = packet.dependencyResults;
  if (call.roleId !== "worker" || !Array.isArray(rows)) return;
  const split = packet.kind === "runtime_request_tool_results_v1";
  if (split && (packet.source !== "previous_worker" || rows.length !== 1)) return;
  if (!split && (packet.kind !== "runtime_worker_assignment" || packet.callId !== call.callId ||
      packet.invocationAttempt !== call.activationCount || packet.parentCallId !== call.parentCallId ||
      packet.depth !== call.depth)) return;
  for (const row of rows) {
    if (!isRecord(row) || row.roleId !== "worker" || row.outcome !== "completed" ||
        row.summaryProjection !== undefined || !isRecord(row.evidence)) continue;
    const ref = row.resultRef;
    if (typeof ref !== "string" || !call.dependencyResultRefs.includes(ref) ||
        rows.filter(other => isRecord(other) && other.resultRef === ref).length !== 1) continue;
    const owner = binding.owners.get(ref);
    if (!owner || owner.compacted || !owner.result.workerReportBinding) continue;
    const result = owner.result;
    const receipt = result.receipt;
    if (result.outcome !== row.outcome || result.producerCallId !== row.producerCallId ||
        receipt?.kind !== "work_result_v1" || !isDeepStrictEqual(receipt, row.receipt)) continue;
    const tools = split ? packet : row.evidence.requestToolResults;
    if (!isRecord(tools) || tools.kind !== "runtime_request_tool_results_v1" ||
        tools.authority !== "reference_data" || tools.sourceRevision !== receipt.sourceRevision ||
        !Array.isArray(tools.results)) continue;
    const coverage = tools.coverage;
    if (coverage !== undefined && (!isRecord(coverage) || coverage.kind !== "call" ||
        coverage.callId !== result.producerCallId)) continue;
    const lineage = projectRoleCallWorkResultLineage({ state: head.state, receipt });
    if (!lineage) continue;
    const observations = tools.results.filter(isRecord);
    for (const observation of observations) {
      const id = observation.executionId;
      if (typeof id !== "string" || observation.callId !== result.producerCallId ||
          !lineage.capabilityExecutionIds.includes(id) || observations.filter(other => other.executionId === id).length !== 1) continue;
      // Host-confirmed writes are added after report admission. Leave them on
      // the visible row, but compare the original observation to its binding.
      const { appliedFileWrites: _writes, ...original } = observation;
      if (!workerReportContainsObservation(result, original)) continue;
      visit(observation, {
        kind: packet.kind, resultRef: ref, executionId: id,
        field: (split ? "" : "dependencyResults[].evidence.requestToolResults.") + "results[].adapterResult.result.content",
      });
    }
  }
}

/** A Worker can relay a successful execution even when the original task failed.
 * Validate the selected producer's lineage independently of the relay's own work. */
export function visitDependencyObservations(
  packet: Row, binding: HandoffBinding, visit: Visit, relay?: RoleCallResult,
): void {
  const { head, call } = binding.batch;
  let consumer: RoleCallFrame;
  if (relay) {
    const worker = head.state.calls.find(frame => frame.callId === relay.producerCallId);
    if (worker?.roleId !== "worker" || worker.status !== "completed" ||
        worker.resultRef !== relay.resultRef || worker.parentCallId !== call.callId) return;
    consumer = worker;
  } else {
    if (call.roleId !== "worker" || packet.kind !== "runtime_worker_assignment" ||
        packet.callId !== call.callId || packet.invocationAttempt !== call.activationCount ||
        packet.parentCallId !== call.parentCallId || packet.depth !== call.depth) return;
    consumer = call;
  }
  const rows = relay ? isRecord(packet.evidence) && packet.evidence.dependencyResults : packet.dependencyResults;
  if (!Array.isArray(rows)) return;
  for (const row of rows) {
    if (!isRecord(row) || typeof row.resultRef !== "string" || !Array.isArray(row.observations) ||
        !row.observations.length || row.summaryProjection !== undefined) continue;
    const ref = row.resultRef;
    if (!consumer.dependencyResultRefs.includes(ref) ||
        rows.filter(other => isRecord(other) && other.resultRef === ref).length !== 1) continue;
    const producer = head.state.results.find(result => result.resultRef === ref);
    if (!producer || producer.producerCallId !== row.producerCallId ||
        producer.roleId !== row.roleId || producer.outcome !== row.outcome) continue;
    if (relay) {
      const dep = relay.workerReportBinding?.dependencies.find(item => item.resultRef === ref);
      if (!dep || dep.producerCallId !== row.producerCallId ||
          !isDeepStrictEqual(row.summaryReference, { kind: "worker_result_summary", ...dep })) continue;
    } else {
      const owner = binding.owners.get(ref);
      if (owner?.result !== producer || owner.compacted || row.summary !== producer.summary) continue;
    }
    const expected = projectSelectedDependencyObservations(head, consumer, ref);
    const observations = row.observations.filter(isRecord);
    for (const observation of observations) {
      const id = observation.executionId;
      if (typeof id !== "string" || observations.filter(other => other.executionId === id).length !== 1) continue;
      const original = expected.find(entry => entry.executionId === id);
      if (!original?.adapterResult || !isDeepStrictEqual(observation, JSON.parse(JSON.stringify(original)))) continue;
      visit(observation, {
        kind: packet.kind, ...(relay && { ownerResultRef: relay.resultRef }), resultRef: ref, executionId: id,
        field: (relay ? "evidence." : "") + "dependencyResults[].observations[].adapterResult.result.content",
      });
    }
  }
}
