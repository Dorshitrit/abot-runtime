import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { isRecord } from "../validation/strict-record.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionDigest, type SemanticCompactionSource } from "./semantic-compaction/contracts.js";
import { isDependencyResultSource, readWorkerDependencyCarrier } from "./semantic-compaction/super-dependency-result-source.js";
import { readStoredSourceMessage } from "./semantic-compaction/super-source-message.js";
import { readPlannerDependencyCarrier, type PlannerDependencySelection } from "./super-planner-dependency-binding.js";
import { mapHandoffRows, referenceHandoffDigestCopies, type HandoffRow } from "./super-result-handoff-copies.js";
import { createWorkerReportDigestProjection } from "./super-worker-report-checkpoint-digests.js";

type Carrier = { record: HandoffRow; prefix: string; child?: true };
type Lookup = (result: RoleCallResult) => SemanticCompactionDigest | undefined;
type Visit = (row: HandoffRow, result: RoleCallResult) => HandoffRow;

export function createSuperResultHandoffProjection(
  head: RoleCallLedgerHead, call: RoleCallFrame, planner: PlannerDependencySelection | undefined, lookup: Lookup,
) {
  const results = new Map(head.state.results.map(result => [result.resultRef, result]));
  const existingProjection = createWorkerReportDigestProjection(head, call.callId);
  const readCarrier = (message: ChatMessage): Carrier | undefined => {
    if (message.role !== "user") return;
    if (call.roleId === "planner") {
      const assigned = planner && readPlannerDependencyCarrier(message, planner);
      if (assigned) return assigned;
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
      const projected = visit(row, root);
      return mapHandoffRows(projected, "inheritedReportEvidence", entry => {
        const result = locate(entry);
        if (!result || result.producerCallId !== entry.producerCallId ||
            !root.workerReportBinding?.dependencies.some(ref => ref.resultRef === result.resultRef && ref.producerCallId === result.producerCallId)) return entry;
        return visit(entry, result);
      });
    });
  }

  return {
    projectProviderMessages(messages: readonly ChatMessage[]): readonly ChatMessage[] {
      const visible = new Map<string, SemanticCompactionDigest & { resultRef: string }>();
      const intactReports = messages.map(() => new Set<number>());
      const carriers = messages.map(readCarrier);
      const selected = messages.map((message, index) => {
        const carrier = carriers[index];
        if (!carrier || message.role !== "user") return message;
        let slot = 0;
        const record = visitRows(carrier, (row, result) => {
          const currentSlot = slot++;
          if (!isFullResult(row, result)) return row;
          const digest = lookup(result);
          if (!digest) {
            if (result.workerReportBinding) intactReports[index]!.add(currentSlot);
            return row;
          }
          const duplicate = visible.has(digest.sourceRef);
          visible.set(digest.sourceRef, { ...digest, resultRef: result.resultRef });
          return projectSummary(row, digest, duplicate);
        });
        return record === carrier.record ? message : { ...message, content: carrier.prefix + JSON.stringify(record) };
      });
      // Run the existing tool-digest deduplication only against the reports still visible in full.
      const rendered = existingProjection(selected);
      if (!visible.size) return rendered;
      return rendered.map((message, index) => {
        const carrier = carriers[index];
        if (!carrier || message.role !== "user") return message;
        const row = JSON.parse(message.content.slice(carrier.prefix.length)) as HandoffRow;
        let slot = 0;
        const record = visitRows({ ...carrier, record: row }, entry =>
          referenceHandoffDigestCopies(entry, visible, intactReports[index]!.has(slot++)));
        return record === row ? message : { ...message, content: carrier.prefix + JSON.stringify(record) };
      });
    },

    // A compactor processes one canonical source per call. Supply the digest text locally:
    // references to other documents in the consumer's envelope would be dangling here.
    projectSourceInput(source: SemanticCompactionSource): SemanticCompactionSource {
      const child = source.sourceRef.startsWith("child-result:");
      if (!child && !isDependencyResultSource(source)) return source;
      const result = results.get(source.sourceRef.slice(source.sourceRef.indexOf(":") + 1));
      if (!result) return source;
      const digest = lookup(result);
      if (!digest) return source;
      if (hash(source.content) !== source.sourceFingerprint) throw new Error("context_compaction_source_content_mismatch");
      const message = child ? readStoredSourceMessage(source) : undefined;
      const row = JSON.parse(message ? message.content : source.content);
      if (!isRecord(row) || row.resultRef !== result.resultRef || !isFullResult(row, result)) return source;
      if (child ? row.kind !== "runtime_child_result" || row.callerCallId !== call.callId || row.childCallId !== result.producerCallId
        : row.kind !== "runtime_dependency_result_v1" || row.producerCallId !== result.producerCallId) return source;
      const rendered = projectSummary(row, digest, false);
      const content = JSON.stringify(message ? { ...message, content: JSON.stringify(rendered) } : rendered);
      return { sourceRef: source.sourceRef, sourceFingerprint: hash(content), content };
    },
  };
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
