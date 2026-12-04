import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { workerReportContainsCheckpointDigest } from "../orchestration/role-calls/worker-report-binding.js";
import { isRecord } from "../validation/strict-record.js";
import { readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import { hasSuperContextContract } from "./super-context-policy.js";

type Row = Record<string, unknown>;
type Reports = ReadonlyMap<string, RoleCallResult>;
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

  return (messages: readonly ChatMessage[]): readonly ChatMessage[] => {
    const visible = new Map<string, RoleCallResult>();
    const carriers = messages.map((message) => readCarrier(message, call, reports, visible));
    if (!visible.size) return messages;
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

function projectAssignmentRow(row: Row, call: RoleCallFrame, reports: Reports, visible: Reports): Row {
  const root = selectedReport(row, call, reports);
  if (!root) return row;
  const rendered = projectReport(row, root, visible);
  const withInherited = mapRows(rendered, "inheritedReportEvidence", (entry) => {
    const source = referencedReport(entry, root, visible);
    return source ? projectReport(entry, source, visible) : entry;
  });
  return projectCheckpoints(withInherited, [visible.get(root.resultRef),
    ...inheritedRows(row).map((entry) => referencedReport(entry, root, visible))]);
}

function projectReport(row: Row, reporter: RoleCallResult, visible: Reports): Row {
  if (row.summary !== reporter.summary || row.summaryProjection !== undefined ||
      !reporter.workerReportBinding?.dependencies.some((ref) => visible.has(ref.resultRef))) return row;
  // A validated binding is issued only for a report assembled by the runtime.
  const report = JSON.parse(reporter.summary);
  const evidence = mapRows(report.evidence, "dependencyResults", (dependency) => {
    const refs = [dependency, ...inheritedRows(dependency)].filter((entry) => isRecord(entry.summaryReference));
    return projectCheckpoints(dependency, refs.map((entry) => referencedReport(entry, reporter, visible)));
  });
  return evidence === report.evidence ? row : { ...row, summary: JSON.stringify({ ...report, evidence }) };
}

function projectCheckpoints(row: Row, sources: readonly (RoleCallResult | undefined)[]): Row {
  return mapRows(row, "semanticCheckpoints", (checkpoint) => {
    const source = sources.find((result) => result && result.producerCallId === checkpoint.callId);
    if (!source) return checkpoint;
    return mapRows(checkpoint, "sourceDigests", (entry) => {
      if (!workerReportContainsCheckpointDigest(source, checkpoint, entry)) return entry;
      const { digest: _digest, ...identity } = entry;
      return { ...identity, digestReference: { resultRef: source.resultRef, field: "evidence.requestToolResults.semanticCheckpoint.coveredSources" } };
    });
  });
}

function mapRows(row: Row, key: string, project: (value: Row) => Row): Row {
  const values = row[key];
  if (!Array.isArray(values)) return row;
  const projected = values.map((value) => isRecord(value) ? project(value) : value);
  return projected.some((entry, i) => entry !== values[i]) ? { ...row, [key]: projected } : row;
}
