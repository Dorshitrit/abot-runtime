import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isSemanticCompactionSha256Fingerprint, type SemanticCompactionDigest } from "../../context/semantic-compaction/contracts.js";
import { SEMANTIC_COMPACTION_EVIDENCE_SCOPE } from "../../context/semantic-compaction/evidence-scope.js";
import { exactKeys, isRecord } from "../../validation/strict-record.js";
import { workerCapabilityContextCompactionScopeId } from "../worker-capabilities/payload-contracts.js";
import type { RoleCallFrame, RoleCallPolicy, RoleCallResult, RoleCallState } from "./contracts.js";
import { mustIssueSupervisorWorkResultReceipt } from "./work-result-receipt.js";

export type WorkerReportDependencyReference = Readonly<{
  resultRef: string;
  producerCallId: string;
  summaryFingerprint: string;
}>;

export type WorkerReportBinding = Readonly<{
  kind: "worker_report_dependencies_v1";
  summaryFingerprint: string;
  dependencies: readonly WorkerReportDependencyReference[];
}>;

type ReportDependency = Readonly<{
  resultRef: string;
  producerCallId: string;
  direct?: WorkerReportDependencyReference;
  inherited: readonly WorkerReportDependencyReference[];
}>;
type OwnObservationView = Readonly<{
  executionId: string; invocationAttempt: number; capabilityId: string; declaredEffect?: string; fingerprint: string;
  outcome: "succeeded" | "failed";
}>;
type CheckpointView = Readonly<{
  scopeId: string;
  sourceRevision: number;
  digests: ReadonlyMap<string, SemanticCompactionDigest>;
}>;
type Report = Readonly<{
  callId: string;
  parentCallId: string;
  invocationAttempt: number;
  rows: readonly ReportDependency[];
  references: readonly WorkerReportDependencyReference[];
  ownObservations: readonly OwnObservationView[];
  ownCheckpoint?: CheckpointView;
  coveredCheckpoint?: CheckpointView;
}>;

const issued = new WeakMap<WorkerReportBinding, string>();
const parsed = new WeakMap<WorkerReportBinding, { summary: string; report: Report }>();
const hashes = new WeakMap<RoleCallResult, string>();
const verifiedObservations = new WeakMap<RoleCallResult, ReadonlyMap<string, string>>();
type VerifiedCheckpoint = { requestId: string; checkpoint: CheckpointView };
const verifiedCheckpoints = new WeakMap<RoleCallResult, VerifiedCheckpoint>();
const verifiedCoverage = new WeakMap<RoleCallResult, VerifiedCheckpoint>();

export function workerReportSummaryFingerprint(summary: string): string {
  return "sha256:" + createHash("sha256").update(summary).digest("hex");
}

/** Called on the assembler's return path only, never to classify authored text. */
export function issueWorkerReportBinding(summary: string, requestId: string): WorkerReportBinding | undefined {
  const report = readReport(summary);
  if (!report.references.length && !report.ownObservations.length && !report.ownCheckpoint) return undefined;
  const binding: WorkerReportBinding = Object.freeze({
    kind: "worker_report_dependencies_v1",
    summaryFingerprint: workerReportSummaryFingerprint(summary),
    dependencies: report.references,
  });
  issued.set(binding, requestId);
  parsed.set(binding, { summary, report });
  return binding;
}

export function isIssuedWorkerReportBinding(input: unknown, requestId?: string): input is WorkerReportBinding {
  if (!isRecord(input)) return false;
  const owner = issued.get(input as WorkerReportBinding);
  return owner !== undefined && (requestId === undefined || owner === requestId);
}

/** The ledger takes a private command copy. Carry only the original immutable issued token across that copy. */
export function preserveWorkerReportIssuance(original: unknown, captured: unknown): unknown {
  if (isRecord(captured) && captured.type === "return_child" && isRecord(original) &&
      isIssuedWorkerReportBinding(original.workerReportBinding)) {
    captured.workerReportBinding = original.workerReportBinding;
  }
  return captured;
}

/** Also runs against the whole restored ledger before any approval effect, including when no compaction ran. */
export function isWorkerReportBindingValid(
  state: RoleCallState, policy: RoleCallPolicy, producer: RoleCallFrame, result: RoleCallResult,
): boolean {
  const binding = result.workerReportBinding;
  if (binding === undefined) return true;
  if (producer.roleId !== "worker" || result.outcome !== "completed" ||
      !mustIssueSupervisorWorkResultReceipt({ child: producer, policy }) ||
      !isRecord(binding) || !exactKeys(binding, ["kind", "summaryFingerprint", "dependencies"]) ||
      binding.kind !== "worker_report_dependencies_v1" || !Array.isArray(binding.dependencies)) return false;
  try {
    const cached = parsed.get(binding);
    const report = cached?.summary === result.summary ? cached.report : readReport(result.summary);
    if (report.callId !== producer.callId || report.parentCallId !== producer.parentCallId ||
        report.invocationAttempt !== producer.activationCount || workerReportResultFingerprint(result) !== binding.summaryFingerprint ||
        !isDeepStrictEqual(report.references, binding.dependencies)) return false;
    for (const row of report.rows) {
      const direct = state.results.find(candidate => candidate.resultRef === row.resultRef);
      if (!direct || direct.producerCallId !== row.producerCallId ||
          !producer.dependencyResultRefs.includes(row.resultRef) || direct === result ||
          (row.direct && !matchesResult(row.direct, direct))) return false;
      for (const inherited of row.inherited) {
        if (!direct.workerReportBinding?.dependencies.some(ref => isDeepStrictEqual(ref, inherited))) return false;
        const target = state.results.find(candidate => candidate.resultRef === inherited.resultRef);
        if (!target || target === result || !matchesResult(inherited, target)) return false;
      }
    }
    for (const view of report.ownObservations) {
      const execution = state.capabilityExecutions.find(candidate => candidate.executionId === view.executionId);
      if (execution?.callId !== producer.callId || execution.invocationAttempt !== view.invocationAttempt ||
          execution.capabilityId !== view.capabilityId || execution.declaredEffect !== view.declaredEffect ||
          execution.status !== "settled" || execution.outcome !== view.outcome)
        return false;
    }
    const hasOwnCheckpoint = report.ownCheckpoint && bindOwnCheckpoint(state, result, report.ownCheckpoint);
    if (!hasOwnCheckpoint && !report.references.length && !report.ownObservations.length) return false;
    if (report.ownObservations.length && Object.isFrozen(result) && !verifiedObservations.has(result))
      verifiedObservations.set(result, new Map(report.ownObservations.map(view => [view.executionId, view.fingerprint])));
    // Coverage alone never issues a binding or establishes execution ownership.
    if (report.coveredCheckpoint && Object.isFrozen(result) && !verifiedCoverage.has(result))
      verifiedCoverage.set(result, { requestId: state.requestId, checkpoint: report.coveredCheckpoint });
    if (!cached && Object.isFrozen(binding)) parsed.set(binding, { summary: result.summary, report });
    return true;
  } catch {
    return false;
  }
}

function matchesResult(ref: WorkerReportDependencyReference, result: RoleCallResult): boolean {
  return ref.producerCallId === result.producerCallId && ref.summaryFingerprint === workerReportResultFingerprint(result);
}

export function workerReportResultFingerprint(result: RoleCallResult): string {
  const cached = hashes.get(result);
  if (cached) return cached;
  const value = workerReportSummaryFingerprint(result.summary);
  if (Object.isFrozen(result)) hashes.set(result, value);
  return value;
}

/** Only the producer's verified observation or checkpoint can establish ownership.
 * Dependency coverage and result-shaped copies do not qualify. */
export function workerReportOwnsExecution(result: RoleCallResult, executionId: string): boolean {
  return verifiedObservations.get(result)?.has(executionId) === true ||
    verifiedCheckpoints.get(result)?.checkpoint.digests.has(executionId) === true;
}

/** A marked result must have passed ledger admission or restore. A result-shaped copy has no authority. */
export function workerReportContainsObservation(result: RoleCallResult, observation: unknown): boolean {
  const index = verifiedObservations.get(result);
  if (!index || !isRecord(observation) || typeof observation.executionId !== "string") return false;
  const expected = index.get(observation.executionId);
  return expected !== undefined && expected === observationViewFingerprint(observation);
}

/** Compare only a bound, producer-owned digest already visible in the immutable report. */
export function workerReportContainsCheckpointDigest(
  result: RoleCallResult, checkpoint: Record<string, unknown>, digest: Record<string, unknown>,
): boolean {
  return matchesCheckpoint(verifiedCheckpoints.get(result), result, checkpoint, digest);
}

/** A visible copy only. The consumer must independently prove inherited execution lineage. */
export function workerReportDisplaysCheckpointDigest(
  result: RoleCallResult, checkpoint: Record<string, unknown>, digest: Record<string, unknown>,
): boolean {
  return matchesCheckpoint(verifiedCoverage.get(result), result, checkpoint, digest);
}

function matchesCheckpoint(
  verified: VerifiedCheckpoint | undefined, result: RoleCallResult,
  checkpoint: Record<string, unknown>, digest: Record<string, unknown>,
): boolean {
  if (!verified || checkpoint.requestId !== verified.requestId || checkpoint.callId !== result.producerCallId ||
      checkpoint.kind !== "runtime_semantic_compaction_checkpoint_v2" || checkpoint.roleId !== "worker" ||
      checkpoint.scopeId !== verified.checkpoint.scopeId || checkpoint.sourceRevision !== verified.checkpoint.sourceRevision ||
      !isDeepStrictEqual(checkpoint.evidenceScope, SEMANTIC_COMPACTION_EVIDENCE_SCOPE) || typeof digest.sourceRef !== "string")
    return false;
  return isDeepStrictEqual(verified.checkpoint.digests.get(digest.sourceRef), digest);
}

function bindOwnCheckpoint(state: RoleCallState, result: RoleCallResult, checkpoint: CheckpointView): boolean {
  const previous = verifiedCheckpoints.get(result);
  if (previous) return previous.requestId === state.requestId;
  const digests = new Map<string, SemanticCompactionDigest>();
  for (const execution of state.capabilityExecutions) {
    const digest = checkpoint.digests.get(execution.executionId);
    if (digest && execution.callId === result.producerCallId && execution.status === "settled")
      digests.set(digest.sourceRef, digest);
  }
  if (!digests.size) return false;
  if (Object.isFrozen(result)) verifiedCheckpoints.set(result, { requestId: state.requestId, checkpoint: { ...checkpoint, digests } });
  return true;
}

function observationViewFingerprint(row: Record<string, unknown>): string | undefined {
  if (row.summaryProjection !== undefined || row.supersededByExecutionIds !== undefined ||
      !isRecord(row.adapterResult)) return undefined;
  if (row.adapterResult.kind === "registered_tool_execution_result_v1" &&
      (!isRecord(row.adapterResult.result) || typeof row.adapterResult.result.content !== "string")) return undefined;
  return workerReportSummaryFingerprint(JSON.stringify(row));
}

function readOwnObservations(report: Record<string, unknown>, results: readonly unknown[]): readonly OwnObservationView[] {
  const views: OwnObservationView[] = [];
  for (const row of results) {
    if (!isRecord(row) || row.callId !== report.callId || typeof row.executionId !== "string" ||
        typeof row.invocationAttempt !== "number" || typeof row.capabilityId !== "string" ||
        (row.outcome !== "succeeded" && row.outcome !== "failed") ||
        (row.declaredEffect !== undefined && typeof row.declaredEffect !== "string")) continue;
    const fingerprint = observationViewFingerprint(row);
    if (fingerprint) views.push({ executionId: row.executionId, invocationAttempt: row.invocationAttempt,
      capabilityId: row.capabilityId, declaredEffect: row.declaredEffect, outcome: row.outcome, fingerprint });
  }
  return views;
}

function readCheckpoint(report: Record<string, unknown>, checkpoint: unknown): Pick<Report, "ownCheckpoint" | "coveredCheckpoint"> {
  if (!isRecord(checkpoint) || typeof report.sourceRevision !== "number" || typeof report.callId !== "string" ||
      checkpoint.callId !== report.callId || typeof checkpoint.scopeId !== "string" ||
      checkpoint.kind !== "runtime_semantic_compaction_checkpoint_v2" || checkpoint.roleId !== "worker" ||
      checkpoint.scopeId !== workerCapabilityContextCompactionScopeId(report.callId) ||
      !isDeepStrictEqual(checkpoint.evidenceScope, SEMANTIC_COMPACTION_EVIDENCE_SCOPE) ||
      typeof checkpoint.checkpointSourceRevision !== "number" || !Number.isSafeInteger(checkpoint.checkpointSourceRevision) ||
      checkpoint.checkpointSourceRevision < 0 || checkpoint.checkpointSourceRevision > report.sourceRevision ||
      !Array.isArray(checkpoint.coveredSources) || !Array.isArray(checkpoint.coveredResults)) return {};
  const receipts = new Map(checkpoint.coveredResults.filter((row: unknown) =>
    isRecord(row) && row.callId === report.callId && row.summaryProjection === undefined && row.supersededByExecutionIds === undefined)
    .map((row: Record<string, unknown>) => [row.executionId, row.sourceFingerprint] as const));
  const digests = new Map<string, SemanticCompactionDigest>();
  const covered = new Map<string, SemanticCompactionDigest>();
  let unique = true;
  for (const row of checkpoint.coveredSources) {
    if (!isRecord(row) || !exactKeys(row, ["sourceRef", "sourceFingerprint", "digest"]) ||
        typeof row.sourceRef !== "string" || !isSemanticCompactionSha256Fingerprint(row.sourceFingerprint) ||
        typeof row.digest !== "string" || !row.digest.trim()) continue;
    const digest = { sourceRef: row.sourceRef, sourceFingerprint: row.sourceFingerprint, digest: row.digest };
    if (covered.has(row.sourceRef)) unique = false;
    covered.set(row.sourceRef, digest);
    if (receipts.get(row.sourceRef) !== row.sourceFingerprint) continue;
    if (digests.has(row.sourceRef)) return {};
    digests.set(row.sourceRef, digest);
  }
  const identity = { scopeId: checkpoint.scopeId, sourceRevision: checkpoint.checkpointSourceRevision };
  return {
    ownCheckpoint: digests.size ? { ...identity, digests } : undefined,
    coveredCheckpoint: unique && covered.size > digests.size ? { ...identity, digests: covered } : undefined,
  };
}

function readReport(summary: string): Report {
  const report: unknown = JSON.parse(summary);
  if (!isRecord(report) || report.kind !== "runtime_worker_execution_report_v1" ||
      typeof report.callId !== "string" || typeof report.parentCallId !== "string" ||
      typeof report.invocationAttempt !== "number" || !isRecord(report.evidence) ||
      !Array.isArray(report.evidence.dependencyResults)) throw new Error("worker_report_shape_invalid");
  const all = new Map<string, WorkerReportDependencyReference>();
  function readPointer(row: unknown): WorkerReportDependencyReference | undefined {
    if (!isRecord(row)) throw new Error("worker_report_dependency_invalid");
    const ref = row.summaryReference;
    if (ref === undefined) return undefined;
    if (!isRecord(ref) || !exactKeys(ref, ["kind", "resultRef", "producerCallId", "summaryFingerprint"]) ||
        ref.kind !== "worker_result_summary" || row.summaryProjection !== undefined || row.summary !== undefined ||
        typeof ref.resultRef !== "string" || ref.resultRef !== row.resultRef ||
        typeof ref.producerCallId !== "string" || ref.producerCallId !== row.producerCallId ||
        typeof ref.summaryFingerprint !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(ref.summaryFingerprint))
      throw new Error("worker_report_reference_invalid");
    const pointer = Object.freeze({
      resultRef: ref.resultRef, producerCallId: ref.producerCallId, summaryFingerprint: ref.summaryFingerprint,
    });
    const previous = all.get(ref.resultRef);
    if (previous && !isDeepStrictEqual(previous, pointer)) throw new Error("worker_report_reference_conflict");
    all.set(ref.resultRef, pointer);
    return pointer;
  }
  const rows = report.evidence.dependencyResults.map((row: unknown) => {
    if (!isRecord(row) || typeof row.resultRef !== "string" || typeof row.producerCallId !== "string" ||
        (row.inheritedReportEvidence !== undefined && !Array.isArray(row.inheritedReportEvidence)))
      throw new Error("worker_report_dependency_invalid");
    const direct = readPointer(row);
    const inherited = (row.inheritedReportEvidence ?? []).map(readPointer)
      .filter((ref: WorkerReportDependencyReference | undefined) => ref !== undefined);
    return { resultRef: row.resultRef, producerCallId: row.producerCallId, direct, inherited };
  });
  const capsule = report.evidence.requestToolResults;
  const toolResults = isRecord(capsule) && capsule.kind === "runtime_request_tool_results_v1" &&
    capsule.authority === "reference_data" && capsule.sourceRevision === report.sourceRevision && Array.isArray(capsule.results)
    ? { results: capsule.results, checkpoint: capsule.semanticCheckpoint } : undefined;
  return { callId: report.callId, parentCallId: report.parentCallId, invocationAttempt: report.invocationAttempt,
    rows, references: Object.freeze([...all.values()]), ownObservations: toolResults ? readOwnObservations(report, toolResults.results) : [],
    ...readCheckpoint(report, toolResults?.checkpoint) };
}
