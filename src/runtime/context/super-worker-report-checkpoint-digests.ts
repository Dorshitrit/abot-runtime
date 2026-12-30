import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportContainsCheckpointDigest, workerReportDisplaysCheckpointDigest } from "../orchestration/role-calls/worker-report-binding.js";
import { isRecord } from "../validation/strict-record.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import { hasSuperContextContract } from "./super-context-policy.js";
import { projectSelectedDependencyObservations } from "./super-dependency-observation-lineage.js";
import { createCapabilityResultCompactionSource } from "./capability-result-compaction-source.js";

type Row = Record<string, unknown>;
type Reports = ReadonlyMap<string, RoleCallResult>;
type Visible = { reports: Reports; projectDigest: ReturnType<typeof createDigestProjection> };
type Carrier = { record: Row; prefix: string; child?: RoleCallResult };

/** The provider may read the same checkpoint through two selected reports. Keep
 * the source reports intact for independent compaction, persistence and restore. */
export function createWorkerReportDigestProjection(head: RoleCallLedgerHead, callId: string) {
  const call = head.state.calls.find((frame) => frame.callId === callId);
  if (!call || (call.roleId !== "planner" && call.roleId !== "worker") ||
      !hasSuperContextContract(head.policy.authority, "delegated." + call.roleId))
    return (messages: readonly ChatMessage[]) => messages;
  const reports = new Map(head.state.results.filter((result) => result.workerReportBinding)
    .map((result) => [result.resultRef, result]));
  if (!reports.size) return (messages: readonly ChatMessage[]) => messages;

  const projectDigest = createDigestProjection(head, call);
  return (messages: readonly ChatMessage[]): readonly ChatMessage[] => {
    const admitted = new Map<string, RoleCallResult>();
    const carriers = messages.map((message) => readCarrier(message, call, reports, admitted));
    if (!admitted.size) return messages;
    const visible = { reports: admitted, projectDigest };
    return messages.map((message, index) => {
      const carrier = carriers[index];
      if (!carrier || message.role !== "user") return message;
      const { record, prefix, child } = carrier;
      const projected = child
        ? projectReport(record, child, visible)
        : mapRows(record, "dependencyResults", (row) => projectAssignmentRow(row, call, reports, visible));
      return projected === record ? message : { ...message, content: prefix + JSON.stringify(projected) };
    });
  };
}

/** Only complete reports actually present in this admission can supply a digest. */
function readCarrier(message: ChatMessage, call: RoleCallFrame, reports: Reports, visible: Map<string, RoleCallResult>): Carrier | undefined {
  if (message.role !== "user") return;
  if (call.roleId === "planner") {
    let row: unknown;
    try { row = JSON.parse(message.content); } catch { return; }
    if (!isRecord(row) || row.kind !== "runtime_child_result" || row.callerCallId !== call.callId ||
        typeof row.childCallId !== "string" || !call.childCallIds.includes(row.childCallId) || typeof row.resultRef !== "string") return;
    const child = fullVisibleReport(row, reports.get(row.resultRef), row.childCallId);
    if (!child) return;
    visible.set(child.resultRef, child);
    return { record: row, prefix: "", child };
  }
  if (call.roleId !== "worker") return;
  const carrier = readWorkerDependencyCarrier(message);
  if (!carrier) return;
  const binding = carrier.prefix ? carrier.record.worker : carrier.record;
  if (!isRecord(binding) || binding.callId !== call.callId || binding.invocationAttempt !== call.activationCount) return;
  for (const row of carrier.dependencies) {
    const root = selectedReport(row, call, reports);
    if (!root) continue;
    if (fullVisibleReport(row, root, row.producerCallId)) visible.set(root.resultRef, root);
    for (const inherited of inheritedRows(row)) {
      const source = referencedReport(inherited, root, reports);
      if (source && fullVisibleReport(inherited, source, inherited.producerCallId)) visible.set(source.resultRef, source);
    }
  }
  return carrier;
}

function fullVisibleReport(row: Row, result: RoleCallResult | undefined, producer: unknown) {
  if (result && result.producerCallId === producer && row.roleId === result.roleId && row.outcome === result.outcome &&
      row.summaryProjection === undefined && row.summary === result.summary) return result;
}

function selectedReport(row: Row, call: RoleCallFrame, reports: Reports) {
  if (typeof row.resultRef !== "string" || !call.dependencyResultRefs.includes(row.resultRef)) return;
  const result = reports.get(row.resultRef);
  if (result?.producerCallId === row.producerCallId) return result;
}

function inheritedRows(row: Row): Row[] {
  return Array.isArray(row.inheritedReportEvidence) ? row.inheritedReportEvidence.filter(isRecord) : [];
}

function referencedReport(row: Row, reporter: RoleCallResult, reports: Reports) {
  const result = typeof row.resultRef === "string" ? reports.get(row.resultRef) : undefined;
  if (!result || result.producerCallId !== row.producerCallId) return;
  const admitted = reporter.workerReportBinding?.dependencies.some((ref) => ref.resultRef === result.resultRef &&
    ref.producerCallId === result.producerCallId && ref.summaryFingerprint === result.workerReportBinding?.summaryFingerprint);
  return admitted ? result : undefined;
}

function projectAssignmentRow(row: Row, call: RoleCallFrame, reports: Reports, visible: Visible): Row {
  const root = selectedReport(row, call, reports);
  if (!root) return row;
  const rendered = projectReport(row, root, visible);
  const withInherited = mapRows(rendered, "inheritedReportEvidence", (entry) => {
    const source = referencedReport(entry, root, visible.reports);
    return source ? projectReport(entry, source, visible) : entry;
  });
  return projectCheckpoints(withInherited, visible, [visible.reports.get(root.resultRef),
    ...inheritedRows(row).map((entry) => referencedReport(entry, root, visible.reports))]);
}

function projectReport(row: Row, reporter: RoleCallResult, visible: Visible): Row {
  if (row.summary !== reporter.summary || row.summaryProjection !== undefined ||
      !reporter.workerReportBinding?.dependencies.some((ref) => visible.reports.has(ref.resultRef))) return row;
  // A validated binding is issued only for a report assembled by the runtime.
  const report = JSON.parse(reporter.summary);
  const evidence = mapRows(report.evidence, "dependencyResults", (dependency) => {
    const refs = [dependency, ...inheritedRows(dependency)].filter((entry) => isRecord(entry.summaryReference));
    return projectCheckpoints(dependency, visible, refs.map((entry) => referencedReport(entry, reporter, visible.reports)));
  });
  return evidence === report.evidence ? row : { ...row, summary: JSON.stringify({ ...report, evidence }) };
}

// An earlier Worker's observation can be covered by a later checkpoint without
// being a receipt of the reporting Worker. Verify the original selected bytes.
function createDigestProjection(head: RoleCallLedgerHead, call: RoleCallFrame) {
  const inherited = new Map<RoleCallResult, ReadonlyMap<string, string>>();
  function matchesInheritedSource(source: RoleCallResult, checkpoint: Row, entry: Row) {
    if (!workerReportDisplaysCheckpointDigest(source, checkpoint, entry) || typeof entry.sourceRef !== "string") return false;
    let fingerprints = inherited.get(source);
    if (!fingerprints) {
      const producer = head.state.calls.find(frame => frame.callId === source.producerCallId);
      if (!producer || producer.status !== "completed" || producer.resultRef !== source.resultRef) return false;
      const selected = projectSelectedDependencyObservations(head, producer, undefined, "storage");
      fingerprints = new Map(selected.map(observation => [
        observation.executionId, createCapabilityResultCompactionSource(observation).sourceFingerprint,
      ]));
      inherited.set(source, fingerprints);
    }
    return fingerprints.get(entry.sourceRef) === entry.sourceFingerprint;
  }
  return (source: RoleCallResult, checkpoint: Row, entry: Row) => {
    if (checkpoint.requestId !== head.state.requestId) return entry;
    const own = workerReportContainsCheckpointDigest(source, checkpoint, entry);
    if (!own && !matchesInheritedSource(source, checkpoint, entry)) return entry;
    // Worker decisions move requestToolResults into a previous_worker packet.
    // Address its checkpoint by scope, independent of its final nesting.
    const digestReference = call.roleId === "worker"
      ? { resultRef: source.resultRef, scopeId: checkpoint.scopeId, field: "coveredSources" }
      : { resultRef: source.resultRef, field: "evidence.requestToolResults.semanticCheckpoint.coveredSources" };
    const { digest: _digest, ...identity } = entry;
    const reduced = { ...identity, digestReference };
    return own || JSON.stringify(reduced).length < JSON.stringify(entry).length ? reduced : entry;
  };
}

function projectCheckpoints(row: Row, visible: Visible, sources: readonly (RoleCallResult | undefined)[]): Row {
  return mapRows(row, "semanticCheckpoints", (checkpoint) => {
    const source = sources.find((result) => result && result.producerCallId === checkpoint.callId);
    if (!source) return checkpoint;
    return mapRows(checkpoint, "sourceDigests", entry => visible.projectDigest(source, checkpoint, entry));
  });
}

function mapRows(row: Row, key: string, project: (value: Row) => Row): Row {
  const values = row[key];
  if (!Array.isArray(values)) return row;
  const projected = values.map((value) => isRecord(value) ? project(value) : value);
  return projected.some((entry, i) => entry !== values[i]) ? { ...row, [key]: projected } : row;
}
