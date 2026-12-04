import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportContainsObservation } from "../orchestration/role-calls/worker-report-binding.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import type { SuperWorkerCompactionSidecar } from "./super-worker-compaction-sidecar.js";

type Row = Record<string, unknown>;
const originals = new WeakMap<ChatMessage, { sidecar: SuperWorkerCompactionSidecar; original: ChatMessage }>();

/** Only the compactor of the same captured Worker input can recover the independently eligible observation lane. */
export function readWorkerReportObservationSource(message: ChatMessage, sidecar: SuperWorkerCompactionSidecar): ChatMessage {
  const binding = originals.get(message);
  return binding?.sidecar.head === sidecar.head && binding.sidecar.callId === sidecar.callId ? binding.original : message;
}

/** A complete report can represent its own exact observation in this carrier and this admission only. */
export function projectSingleCopyWorkerReportView(message: ChatMessage, sidecar: SuperWorkerCompactionSidecar): ChatMessage {
  const original = readWorkerReportObservationSource(message, sidecar);
  if (original.role !== "user") return original;
  const carrier = readWorkerDependencyCarrier(original);
  if (!carrier?.dependencies.some((row) => Array.isArray(row.observations))) return original;
  const owner = carrier.prefix ? carrier.record.worker as Row : carrier.record;
  if (owner?.callId !== sidecar.callId || owner.invocationAttempt !== sidecar.invocationAttempt) return original;
  const call = sidecar.head.state.calls.find((entry) => entry.callId === sidecar.callId);
  if (call?.roleId !== "worker") return original;
  const results = new Map(sidecar.head.state.results.map((entry) => [entry.resultRef, entry]));
  const reports = new Set<RoleCallResult>();
  for (const row of carrier.dependencies) {
    if (typeof row.resultRef !== "string" || !call.dependencyResultRefs.includes(row.resultRef)) continue;
    const direct = results.get(row.resultRef);
    if (!direct || direct.producerCallId !== row.producerCallId) continue;
    includeFullReport(reports, direct, row);
    if (!Array.isArray(row.inheritedReportEvidence)) continue;
    for (const inherited of row.inheritedReportEvidence) {
      const admitted = direct.workerReportBinding?.dependencies.some((entry) =>
        entry.resultRef === inherited?.resultRef && entry.producerCallId === inherited.producerCallId);
      if (admitted) includeFullReport(reports, results.get(inherited.resultRef), inherited);
    }
  }
  if (!reports.size) return original;
  const owners = [...reports];
  let changed = false;
  const dependencies = carrier.dependencies.map((row) => {
    if (!Array.isArray(row.observations)) return row;
    const remaining = row.observations.filter((observation) =>
      !sidecar.eligibleExecutionIds.includes(observation?.executionId) ||
      !owners.some((report) => workerReportContainsObservation(report, observation)));
    if (remaining.length === row.observations.length) return row;
    changed = true;
    const { observations: _omitted, ...rest } = row;
    return remaining.length ? { ...rest, observations: remaining } : rest;
  });
  if (!changed) return original;
  const projected = Object.freeze({ ...original, content: carrier.prefix + JSON.stringify({ ...carrier.record, dependencyResults: dependencies }) });
  originals.set(projected, { sidecar, original });
  return projected;
}

function includeFullReport(reports: Set<RoleCallResult>, result: RoleCallResult | undefined, visible: Row): void {
  if (result?.workerReportBinding && result.producerCallId === visible.producerCallId &&
      visible.summaryProjection === undefined && result.summary === visible.summary) reports.add(result);
}
