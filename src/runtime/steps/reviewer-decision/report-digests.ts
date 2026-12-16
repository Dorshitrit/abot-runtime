import type { ChatMessage } from "../../../model-gateway/types.js";
import { createReviewerCheckpointSourceLookup } from "./checkpoint-source-coverage.js";
import { dependencyResultSourceRef } from "../../context/semantic-compaction/super-dependency-result-source.js";
import { assertSuperCompactionCheckpointIntegrity } from "../../context/semantic-compaction/super-source-integrity.js";
import type { RequestContextCompactionStore } from "../../context/semantic-compaction/store.js";
import { RETAINED_PREFIX, RETAINED_SUFFIX } from "../../context/super-compaction/checkpoint-excerpts.js";
import { hasSuperContextContract } from "../../context/super-context-policy.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../../orchestration/role-calls/index.js";
import { isWorkerReportBindingValid } from "../../orchestration/role-calls/worker-report-binding.js";
import { projectInheritedWorkerReportEvidence } from "../../orchestration/role-calls/worker-report-evidence.js";
import { isRecord } from "../../validation/strict-record.js";
import { REVIEWER_ITEM_SUMMARY_MAX_LENGTH, type ReviewerFact, type ReviewerEvidence } from "./contracts.js";

type Inputs = Readonly<{
  head: RoleCallLedgerHead; reviewer: RoleCallFrame; requestObjective: string; store?: RequestContextCompactionStore;
  facts: readonly ReviewerFact[]; evidence: readonly ReviewerEvidence[]; evidenceComplete: boolean;
  compactedExecutions: ReadonlyMap<string, string>;
  supersededExecutionRefs: ReadonlyMap<string, readonly string[]>;
  skillGuidanceMessages?: readonly ChatMessage[];
}>;

export function projectReviewerReportFacts(params: Inputs): Readonly<{ facts: readonly ReviewerFact[]; projectionComplete: boolean }> {
  const { head, reviewer, facts, store } = params;
  const unchanged = { facts, projectionComplete: true };
  if (!store || !hasSuperContextContract(head.policy.authority, "delegated.reviewer")) return unchanged;
  const byRef = new Map(head.state.results.map(result => [result.resultRef, result]));
  const selected = reviewer.dependencyResultRefs.map(ref => byRef.get(ref)!);
  const inherited = projectInheritedWorkerReportEvidence(head.state, selected);
  const represented = new Set(facts.filter(fact => fact.kind === "role_result").map(fact => fact.factRef));
  const admitted = new Set(represented);
  for (const ref of represented) for (const row of inherited.get(ref) ?? []) admitted.add(row.resultRef);
  const reports = selectedReportDigests(params, store, selected, admitted);
  const evidence = new Map(params.evidence.map(item => [item.evidenceRef, item]));
  const lookupCheckpointSource = createReviewerCheckpointSourceLookup({
    skillGuidanceMessages: params.skillGuidanceMessages ?? [],
    admittedResults: [...admitted].map(ref => byRef.get(ref)!),
  });
  let projectionComplete = true;
  function projectReport(result: RoleCallResult): string {
    const digest = reports.get(result.resultRef);
    if (digest) return digest;
    const producer = head.state.calls.find(call => call.callId === result.producerCallId);
    if (!producer || !result.workerReportBinding) return result.summary;
    if (!isWorkerReportBindingValid(head.state, head.policy, producer, result))
      throw new Error("reviewer_worker_report_binding_invalid");
    const report = JSON.parse(result.summary);
    if (!isRecord(report.assessment) || report.assessment.authority !== "accepted_model_judgment" ||
        !Array.isArray(report.assessment.evidenceRefs) || !Array.isArray(report.executionOutcomes) ||
        !isRecord(report.evidence)) return result.summary;

    const executionRefs = new Set<string>();
    const dependencyRefs = new Set<string>();
    const guidanceRefs = new Set<string>();
    const superseded = new Map<string, readonly string[]>();
    const unavailable = new Set<string>();
    const collectExecution = (ref: string) => {
      if (evidence.has(ref)) {
        executionRefs.add(ref);
        return;
      }
      const replacements = params.supersededExecutionRefs.get(ref);
      if (replacements?.length && replacements.every(id => evidence.has(id))) {
        superseded.set(ref, replacements);
        for (const id of replacements) executionRefs.add(id);
      } else {
        unavailable.add(ref);
      }
    };
    const collectDependency = (ref: string) => {
      if (admitted.has(ref)) dependencyRefs.add(ref);
      else unavailable.add(ref);
    };
    for (const row of report.executionOutcomes) {
      if (!isRecord(row) || typeof row.executionId !== "string") return result.summary;
      collectExecution(row.executionId);
    }
    for (const row of report.evidence.dependencyResults) collectDependency(row.resultRef);
    for (const ref of report.assessment.evidenceRefs) {
      if (evidence.has(ref) || params.supersededExecutionRefs.has(ref)) collectExecution(ref);
      else if (admitted.has(ref)) dependencyRefs.add(ref);
      else unavailable.add(ref);
    }
    const tool = report.evidence.requestToolResults;
    const missingContent = new Set<string>();
    const missingSections = new Set<string>();
    function checkCheckpointRows(rows: readonly { sourceRef: string; sourceFingerprint: string }[]) {
      for (const row of rows) {
        const ref = row.sourceRef;
        const covered = params.compactedExecutions.get(ref);
        if (covered || evidence.has(ref) || params.supersededExecutionRefs.has(ref)) {
          collectExecution(ref);
          const fingerprintMatches = covered && JSON.parse(covered).source.sourceFingerprint === row.sourceFingerprint;
          if (!fingerprintMatches || (!superseded.has(ref) && covered !== evidence.get(ref)?.content))
            missingContent.add(ref);
          continue;
        }
        const source = lookupCheckpointSource(row);
        if (source?.kind === "guidance") guidanceRefs.add(ref);
        else if (source?.kind === "dependency") collectDependency(source.resultRef);
        else unavailable.add(ref);
      }
    }
    function checkContent(row: Record<string, unknown>) {
      const ref = row.executionId;
      if (typeof ref !== "string") return;
      collectExecution(ref);
      const item = evidence.get(ref);
      if (!item || (item.content && params.compactedExecutions.get(ref) === item.content)) return;
      if (!hasReviewerExecutionContent(row, item)) missingContent.add(ref);
    }
    for (const row of tool?.results ?? []) {
      if (typeof row.executionId !== "string") return result.summary;
      checkContent(row);
    }
    for (const row of tool?.semanticCheckpoint?.coveredResults ?? []) {
      if (typeof row.executionId !== "string") return result.summary;
      collectExecution(row.executionId);
      const item = evidence.get(row.executionId);
      if (item && (!item.content || item.content !== params.compactedExecutions.get(row.executionId)))
        missingContent.add(row.executionId);
    }
    checkCheckpointRows(tool?.semanticCheckpoint?.coveredSources ?? []);
    for (const dependency of report.evidence.dependencyResults) {
      for (const row of dependency.observations ?? []) checkContent(row);
      for (const checkpoint of dependency.semanticCheckpoints ?? []) checkCheckpointRows(checkpoint.sourceDigests);
      for (const inheritedReport of dependency.inheritedReportEvidence ?? []) collectDependency(inheritedReport.resultRef);
    }
    // These are additional, historically admitted views. References to executions alone do not represent them.
    if (report.evidence.checkpoints?.length) missingSections.add("historicalCheckpoints");
    if (report.evidence.operationSupervision) missingSections.add("operationSupervision");
    const projection = { kind: "reviewer_worker_report", assessment: report.assessment,
      ownExecution: report.ownExecution, executionRefs: [...executionRefs], dependencyRefs: [...dependencyRefs],
      ...(superseded.size ? { supersededExecutions: Object.fromEntries(superseded) } : {}),
      ...(guidanceRefs.size ? { guidanceRefs: [...guidanceRefs] } : {}),
      ...(unavailable.size ? { unavailableRefs: [...unavailable] } : {}),
      ...(missingContent.size ? { unavailableContentRefs: [...missingContent] } : {}),
      ...(missingSections.size ? { unavailableSections: [...missingSections] } : {}),
    };
    if (unavailable.size || missingContent.size || missingSections.size || !params.evidenceComplete) projectionComplete = false;
    return JSON.stringify(projection);
  }

  const projected = facts.map(fact => {
    if (fact.kind !== "role_result" || !represented.has(fact.factRef)) return fact;
    const result = byRef.get(fact.factRef)!;
    const direct = projectReport(result);
    const rows = inherited.get(result.resultRef);
    const inheritedReports = rows?.map(row => ({ ...row, summary: projectReport(byRef.get(row.resultRef)!) }));
    const text = inheritedReports ? JSON.stringify({summary: direct, inheritedReportEvidence: inheritedReports}) : direct;
    if (direct === result.summary && !inheritedReports?.some((row, index) => row.summary !== rows![index]!.summary)) return fact;
    const { summaryContinuation: _previous, ...retainedFact } = fact;
    const summary = text.trim().slice(0, REVIEWER_ITEM_SUMMARY_MAX_LENGTH).trimEnd();
    const continuation = text.trim().slice(summary.length);
    return { ...retainedFact, summary, ...(continuation ? { summaryContinuation: continuation } : {}) };
  });
  return { facts: projected, projectionComplete };
}

/** A fresh execution may carry a body the Reviewer did not receive with the effect. */
function hasReviewerExecutionContent(row: Record<string, unknown>, item: ReviewerEvidence): boolean {
  const visible = new Set([item.summary, item.content]);
  if (item.content?.startsWith("{")) {
    try {
      const value = JSON.parse(item.content);
      if (value.kind === "runtime_reviewer_evidence_summary_continuation_v1" &&
          value.evidenceRef === item.evidenceRef && typeof value.summary?.continuation === "string") {
        visible.add(item.summary + value.summary.continuation);
        if (typeof value.originalContent === "string") visible.add(value.originalContent);
      }
    } catch { /* A budgeted excerpt of evidence is not a complete body. */ }
  }
  const included = (value: unknown) => typeof value === "string" && visible.has(value);
  const complete = (text: Record<string, unknown>) => included(text.content) &&
    (text.summary === undefined || included(text.summary));
  if (row.assessment !== undefined && (!isRecord(row.assessment) || !complete(row.assessment))) return false;
  if (!isRecord(row.adapterResult)) return true;
  if (row.adapterResult.kind !== "registered_tool_execution_result_v1" || !isRecord(row.adapterResult.result)) return false;
  const result = row.adapterResult.result;
  return complete(result) &&
    (result.change === undefined || (isRecord(result.change) && complete(result.change))) &&
    !result.media && !result.data &&
    [result.stdout, result.stderr, result.error].every(value => !value || included(value));
}

/** Only the sibling Worker's independently authorized five-field inherited report is equivalent to this report lane. */
function selectedReportDigests(params: Inputs, store: RequestContextCompactionStore,
  selected: readonly RoleCallResult[], admitted: ReadonlySet<string>): ReadonlyMap<string, string> {
  const resultBySource = new Map([...admitted].map(ref => [dependencyResultSourceRef(ref, true), ref]));
  const workers = selected.filter(result => result.roleId === "worker" && admitted.has(result.resultRef));
  const callIds = new Set(workers.map(result => result.producerCallId));
  const checkpoints = [...store.findByCallIds([...callIds])].sort((a, b) =>
    b.sourceRevision - a.sourceRevision || a.scopeId.localeCompare(b.scopeId));
  const reports = new Map<string, string>();
  for (const checkpoint of checkpoints) {
    if (!callIds.has(checkpoint.callId) || checkpoint.roleId !== "worker" ||
        !checkpoint.allowedConsumers.includes("reviewer.decision") || checkpoint.sourceRevision >= params.head.revision) continue;
    const matches = checkpoint.sourceDigests.filter(digest => resultBySource.has(digest.sourceRef));
    if (!matches.length) continue;
    assertSuperCompactionCheckpointIntegrity({ requestId: params.head.state.requestId, prompt: params.requestObjective,
      head: params.head, store, checkpoint });
    for (const source of matches) {
      const ref = resultBySource.get(source.sourceRef)!;
      if (reports.has(ref)) continue;
      if (source.digest.startsWith(RETAINED_PREFIX) &&
          source.digest === RETAINED_PREFIX + store.materializeSource(source.sourceRef, source.sourceFingerprint)!.content + RETAINED_SUFFIX) continue;
      reports.set(ref, JSON.stringify({kind: "compacted_role_report", sourceRef: source.sourceRef,
        sourceFingerprint: source.sourceFingerprint, digest: source.digest}));
    }
  }
  return reports;
}
