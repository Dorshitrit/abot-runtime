import type { ChatMessage } from "../../model-gateway/types.js";
import { createHandoffBindings, type StoredCheckpointMatcher } from "./super-handoff-binding.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { isRecord } from "../validation/strict-record.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionDigest, type SemanticCompactionSource } from "./semantic-compaction/contracts.js";
import { isDependencyResultSource, readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import { readStoredSourceMessage } from "./semantic-compaction/super-source-message.js";
import { mapHandoffRows, referenceHandoffDigestCopies, referenceReportObservations, type HandoffRow } from "./super-result-handoff-copies.js";
import { createWorkerReportDigestProjection } from "./super-worker-report-checkpoint-digests.js";
import { historicalDependency, historicalReportEvidence, projectPreviousWorkerReport } from "./super-historical-evidence.js";
import { createNestedObservationProjection } from "./super-nested-observation-copies.js";
import { projectChildActionCopies, projectWorkerActionCopies } from "./super-action-input-copies.js";
import { projectYieldedWorkerOutput } from "./super-yielded-worker-output.js";
import { projectPreviousProcessOutput } from "./super-worker-process-output.js";
import { projectChildExecutionExplanation } from "./worker-own-execution.js";
import { visibleChildResultMessage } from "./child-own-execution-closing.js";
import { roleOutputLimitExplanation } from "./output-limit-explanation.js";
import { projectCompactionSourceInput } from "./compaction-source-input.js";
import { RETAINED_PREFIX, RETAINED_SUFFIX } from "./super-compaction/checkpoint-excerpts.js";
import type { RequestToolResultsView } from "./request-tool-results.js";
import type { SupervisorToolEvidence } from "./supervisor-tool-evidence.js";

type Carrier = { record: HandoffRow; prefix: string; child?: true };
type Lookup = (result: RoleCallResult) => SemanticCompactionDigest | undefined;
type Visit = (row: HandoffRow, result: RoleCallResult, inherited?: true) => HandoffRow;

export function createSuperResultHandoffProjection(
  head: RoleCallLedgerHead, call: RoleCallFrame, lookup: Lookup,
  supervisorToolEvidence?: SupervisorToolEvidence,
  callerToolResults?: RequestToolResultsView,
  matchesCheckpoint?: StoredCheckpointMatcher,
) {
  const results = new Map(head.state.results.map(result => [result.resultRef, result]));
  const existingProjection = createWorkerReportDigestProjection(head, call.callId);
  const readCarrier = (message: ChatMessage): Carrier | undefined => {
    if (message.role !== "user") return;
    if (call.roleId === "planner" || call.roleId === "supervisor") {
      let row: unknown;
      try { row = JSON.parse(message.content); } catch { return; }
      if (isRecord(row) && row.kind === "runtime_child_result" && row.callerCallId === call.callId &&
          typeof row.childCallId === "string" && call.childCallIds.includes(row.childCallId))
        return { record: row, prefix: "", child: true };
      return;
    }
    const carrier = readWorkerDependencyCarrier(message);
    if (!carrier) return;
    const binding = carrier.prefix ? carrier.record.worker : carrier.record;
    if (isRecord(binding) && binding.callId === call.callId && binding.invocationAttempt === call.activationCount)
      return carrier;
  };

  function visitRows(carrier: Carrier, visit: Visit): HandoffRow {
    const locate = (row: HandoffRow) => typeof row.resultRef === "string" ? results.get(row.resultRef) : undefined;
    if (carrier.child) {
      const result = locate(carrier.record);
      return result && result.producerCallId === carrier.record.childCallId
        ? visit(carrier.record, result) : carrier.record;
    }
    return mapHandoffRows(carrier.record, "dependencyResults", row => {
      const root = locate(row);
      if (!root || root.producerCallId !== row.producerCallId || !call.dependencyResultRefs.includes(root.resultRef)) return row;
      const projected = projectDependencyScope(visit(row, root), root, call);
      return mapHandoffRows(projected, "inheritedReportEvidence", entry => {
        const result = locate(entry);
        if (!result || result.producerCallId !== entry.producerCallId ||
            !root.workerReportBinding?.dependencies.some(ref => ref.resultRef === result.resultRef && ref.producerCallId === result.producerCallId)) return entry;
        return visit(entry, result, true);
      });
    });
  }

  return {
    projectProviderMessages(messages: readonly ChatMessage[]): readonly ChatMessage[] {
      const visible = new Map<string, SemanticCompactionDigest & { resultRef: string }>();
      const bindings = createHandoffBindings(head, call, matchesCheckpoint, callerToolResults);
      const intactReports = messages.map(() => new Set<number>());
      const childReturns = new Set<number>();
      const directWorkers: { row: HandoffRow; result: RoleCallResult }[] = [];
      const carriers = messages.map(readCarrier);
      const selected = messages.map((message, index) => {
        const carrier = carriers[index];
        if (!carrier || message.role !== "user") return message;
        let slot = 0;
        const record = visitRows(carrier, (row, result) => {
          const currentSlot = slot++;
          if (!isFullResult(row, result))
            return carrier.child ? row : projectCompactedDependency(row, call.callId, matchesCheckpoint);
          if (carrier.child && result.roleId === "worker") childReturns.add(index);
          const digest = lookup(result);
          if (carrier.child || (Array.isArray(carrier.record.dependencyResults) && carrier.record.dependencyResults.includes(row)))
            bindings?.record(index, result, !!digest);
          if (!digest) {
            if (carrier.child && result.roleId === "worker") directWorkers.push({ row, result });
            if (result.workerReportBinding) intactReports[index]!.add(currentSlot);
            if (result.outcome !== "failed") return row;
            const producer = head.state.calls.find(frame => frame.callId === result.producerCallId);
            const outputLimitExplanation = roleOutputLimitExplanation(result, producer?.parentCallId);
            return outputLimitExplanation ? { ...row, outputLimitExplanation } : row;
          }
          const duplicate = visible.has(digest.sourceRef);
          visible.set(digest.sourceRef, { ...digest, resultRef: result.resultRef });
          return projectSummary(row, digest, duplicate);
        });
        return record === carrier.record ? message : { ...message, content: carrier.prefix + JSON.stringify(record) };
      });
      // Run the existing tool-digest deduplication only against the reports still visible in full.
      const rendered = existingProjection(projectYieldedWorkerOutput(head, call, directWorkers, selected));
      const sent = new Set<string>();
      const passive = call.roleId === "supervisor" && supervisorToolEvidence?.hasVerifiedCompactedEvidence(rendered)
        ? supervisorToolEvidence : undefined;
      const projectChild = (evidence: HandoffRow, result: RoleCallResult) => {
        const projected = projectChildActionCopies(evidence, result);
        return passive ? passive.projectChildDigests(head, projected, result) : projected;
      };
      return rendered.map((message, index) => {
        const carrier = carriers[index];
        if (!carrier && call.roleId === "worker") return projectWorkerActionCopies(message, head, call.callId);
        if (!carrier || message.role !== "user" || (!visible.size && !intactReports[index]!.size)) return message;
        const row = JSON.parse(message.content.slice(carrier.prefix.length)) as HandoffRow;
        const projectNested = createNestedObservationProjection(head, call, row, results);
        let slot = 0;
        const record = visitRows({ ...carrier, record: row }, (entry, result, inherited) => {
          const intact = intactReports[index]!.has(slot++);
          const projected = visible.size ? referenceHandoffDigestCopies(entry, visible, intact) : entry;
          if (!intact) return projected;
          const projectEvidence = carrier.child ? projectChild : projectNested;
          const separated = separateWorkerEvidence(projected, result, sent, projectEvidence, call, head, !!(carrier.child && bindings));
          // A relay is proven by the enclosing report's dependency lineage.
          // It never gets a direct owner binding in the final sharing pass.
          if (!inherited || !isRecord(separated.evidence)) return separated;
          return { ...separated, evidence: historicalReportEvidence(separated.evidence, call.callId) };
        });
        return record === row ? message : { ...message, content: carrier.prefix + JSON.stringify(record) };
      }).map((message, index) => {
        const visibleMessage = childReturns.has(index) ? visibleChildResultMessage(message)
          : visibleRetainedChildEvidence(message, call);
        return bindings?.bind(index, visibleMessage) ?? visibleMessage;
      });
    },

    // Only sources being processed together can replace an observation in a report.
    // An older checkpoint or an eligible but unselected result is not sufficient.
    forCompaction(sources: readonly SemanticCompactionSource[]) {
      const batch = new Map(sources.map(source => [source.sourceRef, source]));
      return (source: SemanticCompactionSource) => projectSourceInput(source, batch);
    },
  };

  function projectSourceInput(
    source: SemanticCompactionSource, batch: ReadonlyMap<string, SemanticCompactionSource>,
  ): SemanticCompactionSource {
    const child = source.sourceRef.startsWith("child-result:");
    if (!child && !isDependencyResultSource(source)) return source;
    const result = results.get(source.sourceRef.slice(source.sourceRef.indexOf(":") + 1));
    if (!result) return source;
    const digest = lookup(result);
    const boundReportInBatch = result.workerReportBinding && batch.get(source.sourceRef) === source;
    if (!digest && !boundReportInBatch) return source;
    if (hash(source.content) !== source.sourceFingerprint) throw new Error("context_compaction_source_content_mismatch");
    const message = child ? readStoredSourceMessage(source) : undefined;
    const row = JSON.parse(message ? message.content : source.content);
    if (!isRecord(row) || row.resultRef !== result.resultRef || !isFullResult(row, result)) return source;
    if (child ? row.kind !== "runtime_child_result" || row.callerCallId !== call.callId || row.childCallId !== result.producerCallId
      : row.kind !== "runtime_dependency_result_v1" || row.producerCallId !== result.producerCallId) return source;
    const rendered = digest ? projectSummary(row, digest, false) : projectReportSource(row, result, batch, call, head);
    if (rendered === row) return source;
    const content = JSON.stringify(message ? { ...message, content: JSON.stringify(rendered) } : rendered);
    return { sourceRef: source.sourceRef, sourceFingerprint: hash(content), content };
  }
}

/** Strip only the previous assignment in the derived provider view, including
 * failed attempts and compacted dependencies. Binding still uses the original. */
function projectDependencyScope(row: HandoffRow, result: RoleCallResult, consumer: RoleCallFrame) {
  if (consumer.roleId !== "worker" || result.roleId !== "worker" || row.producerObjective === undefined) return row;
  const { producerObjective: _previousAssignment, ...history } = row;
  return history;
}

// A dependency represented by the current checkpoint no longer has a full
// report to bind in the later sharing pass. Verify its attached checkpoints.
function projectCompactedDependency(row: HandoffRow, consumer: string, matches?: StoredCheckpointMatcher) {
  if (!isRecord(row.summaryProjection) || row.summaryProjection.kind !== "semantic_checkpoint") return row;
  if (!matches || !Array.isArray(row.semanticCheckpoints)) return row;
  if (!row.semanticCheckpoints.every(checkpoint => isRecord(checkpoint) && matches(checkpoint))) return row;
  return historicalDependency(row, consumer);
}

function projectReportSource(
  row: HandoffRow, result: RoleCallResult, batch: ReadonlyMap<string, SemanticCompactionSource>, consumer: RoleCallFrame,
  head: RoleCallLedgerHead,
) {
  const report = JSON.parse(result.summary);
  const sources = referenceReportObservations(report.evidence, result, batch);
  const evidence = historicalReportEvidence(withProcessReceipts(sources, head, consumer, result), consumer.callId);
  const visible = projectPreviousWorkerReport(report, consumer);
  if (visible === report && evidence === report.evidence) return row;
  return { ...row, summary: JSON.stringify({ ...visible, evidence }) };
}

/** A checkpoint can carry an exact copy of an old child return. Only project
 * complete, source-bound envelopes, never text written by the summarizer. */
function visibleRetainedChildEvidence(message: ChatMessage, call: RoleCallFrame): ChatMessage {
  if (message.role !== "user" || !message.content.includes("succeededMutationCount") ||
      !message.content.includes("runtime_semantic_compaction_checkpoint_v2")) return message;
  let row: unknown;
  try { row = JSON.parse(message.content); } catch { return message; }
  if (!isRecord(row) || row.kind !== "runtime_semantic_compaction_checkpoint_v2" ||
      row.callId !== call.callId || row.roleId !== call.roleId) return message;
  const projected = mapHandoffRows(row, "coveredSources", entry => {
    const { sourceRef, sourceFingerprint, digest } = entry;
    if (typeof sourceRef !== "string" || !sourceRef.startsWith("child-result:") ||
        typeof digest !== "string" || !digest.startsWith(RETAINED_PREFIX) || !digest.endsWith(RETAINED_SUFFIX)) return entry;
    const content = digest.slice(RETAINED_PREFIX.length, -RETAINED_SUFFIX.length);
    if (hash(content) !== sourceFingerprint) return entry;
    const visible = projectCompactionSourceInput({ content, sourceRef, sourceFingerprint });
    return visible.content === content ? entry : { ...entry, digest: RETAINED_PREFIX + visible.content + RETAINED_SUFFIX };
  });
  return projected === row ? message : { ...message, content: JSON.stringify(projected) };
}

/** Only a complete, ledger-bound report can supply evidence here. Keep the
 * admitted view (including compaction and omissions) separate from judgment. */
function separateWorkerEvidence(
  row: HandoffRow, result: RoleCallResult, sent: Set<string>,
  projectEvidence: ReturnType<typeof createNestedObservationProjection>, consumer: RoleCallFrame,
  head: RoleCallLedgerHead, directChild: boolean,
): HandoffRow {
  const ref = result.resultRef;
  const { evidence, ...report } = JSON.parse(row.summary as string);
  if (sent.has(ref)) {
    const { summary: _summary, ...identity } = row;
    return { ...identity, summaryReference: { resultRef: ref } };
  }
  sent.add(ref);
  const dependencyResultRefs = evidence.dependencyResults.map((entry: HandoffRow) => entry.resultRef);
  const visible = directChild ? projectChildExecutionExplanation(head, row, result, report)
    : projectPreviousWorkerReport(report, consumer);
  const selected = projectEvidence?.(evidence, result) ?? evidence;
  return { ...row, summary: JSON.stringify({ ...visible, dependencyResultRefs }),
    evidence: withProcessReceipts(selected, head, consumer, result) };
}

function withProcessReceipts(
  evidence: HandoffRow, head: RoleCallLedgerHead, consumer: RoleCallFrame, result: RoleCallResult,
) {
  if (consumer.roleId !== "worker" || result.producerCallId === consumer.callId) return evidence;
  const tools = evidence.requestToolResults;
  if (!isRecord(tools) || !isRecord(tools.semanticCheckpoint)) return evidence;
  const checkpoint = projectPreviousProcessOutput(tools.semanticCheckpoint, head, result.producerCallId);
  return checkpoint === tools.semanticCheckpoint ? evidence
    : { ...evidence, requestToolResults: { ...tools, semanticCheckpoint: checkpoint } };
}

function isFullResult(row: HandoffRow, result: RoleCallResult): boolean {
  return row.roleId === result.roleId && row.outcome === result.outcome &&
    row.summaryProjection === undefined && row.summary === result.summary;
}

function projectSummary(row: HandoffRow, digest: SemanticCompactionDigest, duplicate: boolean): HandoffRow {
  return { ...row,
    summary: duplicate ? "See the compacted summary for this result in the current input." : digest.digest,
    summaryProjection: { kind: "compacted_result_handoff", sourceRef: digest.sourceRef,
      sourceFingerprint: digest.sourceFingerprint, omissionMeaning: "partial_evidence_not_original_body_or_completion" },
  };
}
