import type { ChatMessage } from "../../model-gateway/types.js";
import { carryHandoffBinding } from "./super-handoff-binding.js";
import type { RoleCallFrame, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportContainsObservation } from "../orchestration/role-calls/worker-report-binding.js";
import { isRecord } from "../validation/strict-record.js";
import { REQUEST_TOOL_RESULTS_MESSAGE_KIND } from "./request-tool-results.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import { hasSuperContextContract } from "./super-context-policy.js";
import { projectSelectedDependencyObservations } from "./super-dependency-observation-lineage.js";
import type { SuperWorkerCompactionSidecar } from "./super-worker-compaction-sidecar.js";
import { isPreviousWorkerEvidenceFor } from "./super-worker-decision-evidence.js";

type Row = Record<string, unknown>;
type Writes = ReadonlyMap<string, Readonly<{ paths: readonly string[]; omitted: number }>>;
type Carrier = { packet: Row; dependencies: readonly Row[]; previous: boolean };

function readCarrier(message: ChatMessage, call: RoleCallFrame): Carrier | undefined {
  if (message.role !== "user") return;
  if (isPreviousWorkerEvidenceFor(message, call)) {
    const packet = JSON.parse(message.content) as Row;
    const rows = packet.dependencyResults;
    if (packet.source === "previous_worker" && Array.isArray(rows) && rows.length === 1 && isRecord(rows[0]))
      return { packet, dependencies: rows, previous: true };
    return;
  }
  if (!message.content.startsWith('{"kind":"runtime_worker_assignment",') &&
      !message.content.startsWith('{"kind":"runtime_worker_capability_execution_assignment",')) return;
  const carrier = readWorkerDependencyCarrier(message);
  if (!carrier) return;
  const { record, dependencies } = carrier;
  if (record.callId !== call.callId || record.invocationAttempt !== call.activationCount ||
      record.parentCallId !== call.parentCallId || record.depth !== call.depth) return;
  return { packet: record, dependencies, previous: false };
}

/** The producer's revision belongs to the visible report, not the next Worker's head. */
function visibleReportRows(row: Row, result: RoleCallResult, capsule: unknown): readonly unknown[] {
  if (!result.workerReportBinding || row.summaryProjection !== undefined || !isRecord(capsule) ||
      capsule.kind !== REQUEST_TOOL_RESULTS_MESSAGE_KIND || capsule.authority !== "reference_data" ||
      !Array.isArray(capsule.results) || typeof row.summary !== "string" ||
      !row.summary.startsWith('{"kind":"runtime_worker_execution_report_v1",')) return [];
  const coverage = capsule.coverage;
  if (coverage !== undefined && (!isRecord(coverage) || coverage.kind !== "call" ||
      coverage.callId !== result.producerCallId)) return [];
  let report: unknown;
  try { report = JSON.parse(row.summary); } catch { return []; }
  if (!isRecord(report) || report.callId !== result.producerCallId ||
      !Number.isSafeInteger(report.sourceRevision) || report.sourceRevision !== capsule.sourceRevision) return [];
  return capsule.results.filter(observation => workerReportContainsObservation(result, observation));
}

/** The handoff can deduplicate an observation against a full inherited report.
 * Follow only references explicitly carried by this selected producer. */
function visibleObservations(
  row: Row, result: RoleCallResult, results: ReadonlyMap<string, RoleCallResult>, previous?: Row,
): readonly unknown[] {
  const capsule = previous ?? (isRecord(row.evidence) && row.evidence.requestToolResults);
  const observations = [...visibleReportRows(row, result, capsule)];
  if (Array.isArray(row.observations)) observations.push(...row.observations);
  if (Array.isArray(row.inheritedReportEvidence)) {
    for (const inherited of row.inheritedReportEvidence) {
      if (!isRecord(inherited) || typeof inherited.resultRef !== "string" || !isRecord(inherited.evidence)) continue;
      const producer = results.get(inherited.resultRef);
      if (!producer || producer.producerCallId !== inherited.producerCallId || producer.roleId !== inherited.roleId ||
          producer.outcome !== inherited.outcome || !result.workerReportBinding?.dependencies.some(ref =>
            ref.resultRef === producer.resultRef && ref.producerCallId === producer.producerCallId)) continue;
      observations.push(...visibleReportRows(inherited, producer, inherited.evidence.requestToolResults));
    }
  }
  return observations;
}

/** Index only exact observations left in the final provider handoff. Never open
 * stored reports, checkpoints or hidden originals to restore an omitted row. */
export function visibleDependencyWrites(
  messages: readonly ChatMessage[], sidecar: SuperWorkerCompactionSidecar,
): { ids: ReadonlySet<string>; render(writes: Writes): readonly ChatMessage[] } {
  const ids = new Set<string>();
  const { head, callId } = sidecar;
  const call = head?.state.calls.find(frame => frame.callId === callId);
  if (!call || call.roleId !== "worker" || call.status !== "active" || !call.dependencyResultRefs.length ||
      head.state.phase !== "running" || head.state.activeCallId !== callId ||
      head.state.requestId !== sidecar.requestId || head.revision !== sidecar.sourceRevision ||
      call.parentCallId !== sidecar.parentCallId || call.activationCount !== sidecar.invocationAttempt ||
      !hasSuperContextContract(head.policy.authority, "delegated.worker")) return { ids, render: () => messages };

  const selected = new Set(sidecar.eligibleExecutionIds);
  const carriers = new Map<number, { packet: Row; rows: Map<Row, string> }>();
  const results = new Map(head.state.results.map(result => [result.resultRef, result]));
  for (const [index, message] of messages.entries()) {
    const carrier = readCarrier(message, call);
    if (!carrier) continue;
    const { packet, previous, dependencies } = carrier;
    const rows = new Map<Row, string>();
    for (const row of dependencies) {
      if (typeof row.resultRef !== "string" || !call.dependencyResultRefs.includes(row.resultRef)) continue;
      const result = results.get(row.resultRef);
      if (!result || row.producerCallId !== result.producerCallId || row.roleId !== result.roleId ||
          row.outcome !== result.outcome || (previous && result.roleId !== "worker")) continue;
      const observations = visibleObservations(row, result, results, previous ? packet : undefined);
      if (!observations.length) continue;
      const canonical = new Map(projectSelectedDependencyObservations(head, call, result.resultRef)
        .filter(observation => observation.adapterResult?.kind === "registered_tool_execution_result_v1")
        .map(observation => [observation.executionId, observation]));
      for (const observation of observations) {
        if (!isRecord(observation) || typeof observation.executionId !== "string") continue;
        const id = observation.executionId;
        if (!selected.has(id) || ids.has(id) || JSON.stringify(observation) !== JSON.stringify(canonical.get(id))) continue;
        ids.add(id);
        rows.set(observation, id);
      }
    }
    if (rows.size) carriers.set(index, { packet, rows });
  }
  return {
    ids,
    render(writes) {
      let projected: ChatMessage[] | undefined;
      for (const [index, { packet, rows }] of carriers) {
        const message = messages[index]!;
        if (message.role !== "user" || ![...rows.values()].some(id => writes.has(id))) continue;
        // Object identity targets just the admitted copies, even if another
        // field contains identical bytes. Budget retries share no mutations.
        const content = JSON.stringify(packet, (_, value) => {
          const id = rows.get(value);
          const appliedFileWrites = id && writes.get(id);
          return appliedFileWrites ? { ...value, appliedFileWrites } : value;
        });
        projected ??= [...messages];
        projected[index] = carryHandoffBinding(message, { ...message, content });
      }
      return projected ?? messages;
    },
  };
}
