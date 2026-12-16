import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../../orchestration/role-calls/contracts.js";
import { projectInheritedWorkerReportEvidence, type WorkerReportEvidence } from "../../orchestration/role-calls/worker-report-evidence.js";
import { CompactionSourceInvariantError } from "../compaction-source-invariant.js";
import { hasSuperContextContract } from "../super-context-policy.js";
import { isBoundDependencyProducer } from "../../orchestration/role-calls/dependency-scope.js";
import type { SuperWorkerCompactionSidecar } from "../super-worker-compaction-sidecar.js";
import { bindProjectedPlannerDependencyAssignment, readPlannerDependencyCarrier, type PlannerDependencySelection } from "../super-planner-dependency-binding.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionCheckpoint, type SemanticCompactionSource } from "./contracts.js";

const SOURCE_PREFIX = "dependency-result:";
const INHERITED_PREFIX = "inherited-dependency-result:";
const SOURCE_KIND = "runtime_dependency_result_v1";
const COMPACTED_SUMMARY = "Role result evidence is available in the verified compacted source.";
const PAYLOAD_PREFIX = "Canonical runtime context:\n";
const CARRIER_KINDS = new Set([
  "runtime_worker_assignment", "runtime_worker_capability_execution_assignment", "runtime_worker_result_assignment",
]);
const INHERITED_FIELDS = new Set(["resultRef", "producerCallId", "roleId", "outcome", "summary", "summaryProjection"]);
type JsonRecord = Record<string, unknown>;
type Carrier = Readonly<{ prefix: string; record: JsonRecord; dependencies: readonly JsonRecord[] }>;
type DependencySelection = SuperWorkerCompactionSidecar | PlannerDependencySelection;

export function dependencyResultSourceRef(resultRef: string, inherited = false): string {
  return (inherited ? INHERITED_PREFIX : SOURCE_PREFIX) + resultRef;
}

export function isDependencyResultSource(source: SemanticCompactionSource): boolean {
  return source.sourceRef.startsWith(SOURCE_PREFIX) || source.sourceRef.startsWith(INHERITED_PREFIX);
}

/** Immutable result bytes have one identity independent of the selected consumer. */
export function createDependencyResultSource(result: RoleCallResult): SemanticCompactionSource {
  const content = JSON.stringify({ kind: SOURCE_KIND, authority: "reference_data",
    resultRef: result.resultRef, producerCallId: result.producerCallId, roleId: result.roleId,
    outcome: result.outcome, ...(result.steeringVersion !== undefined ? { steeringVersion: result.steeringVersion } : {}),
    summary: result.summary, ...(result.receipt ? { receipt: result.receipt } : {}),
  });
  return Object.freeze({ sourceRef: dependencyResultSourceRef(result.resultRef), sourceFingerprint: hash(content), content });
}

/** The inherited representation admits a summary, without the direct result's receipt and steering fields. */
export function createInheritedReportSource(row: WorkerReportEvidence): SemanticCompactionSource {
  const { resultRef, producerCallId, roleId, outcome, summary } = row;
  const content = JSON.stringify({ kind: SOURCE_KIND, authority: "reference_data", resultRef, producerCallId, roleId, outcome, summary });
  return Object.freeze({ sourceRef: dependencyResultSourceRef(resultRef, true), sourceFingerprint: hash(content), content });
}

/** No active-call requirement: restoration also verifies completed historical consumers. */
export function projectSelectedDependencyResultSources(head: RoleCallLedgerHead, call: RoleCallFrame): readonly SemanticCompactionSource[] {
  if ((call.roleId !== "planner" && call.roleId !== "worker") ||
      !hasSuperContextContract(head.policy.authority, call.roleId === "planner" ? "delegated.planner" : "delegated.worker")) return [];
  if (!head.state.calls.includes(call)) throw new Error("context_compaction_dependency_consumer_invalid");
  const roots = call.dependencyResultRefs.map((ref) => requireSelectedDependencyResult(head, call, ref));
  if (call.roleId === "planner") return Object.freeze(roots.map(createDependencyResultSource));
  const inherited = projectInheritedWorkerReportEvidence(head.state, roots);
  return Object.freeze([
    ...roots.map(createDependencyResultSource),
    ...[...inherited.values()].flatMap((rows) => rows.map(createInheritedReportSource)),
  ]);
}

/** Only the frozen, active Planner invocation may project direct sibling summaries. */
export function createPlannerDependencySelection(head: RoleCallLedgerHead, call: RoleCallFrame): PlannerDependencySelection {
  let sources: ReadonlyMap<string, SemanticCompactionSource> | undefined;
  return Object.freeze({
    role: "planner", head, call,
    sourceMap() {
      sources ??= new Map(projectSelectedDependencyResultSources(head, call).map(source => [source.sourceRef, source]));
      return sources;
    },
  });
}

export function assertDependencyResultSource(params: Readonly<{
  source: SemanticCompactionSource; head: RoleCallLedgerHead; scopeCall?: RoleCallFrame;
}>): void {
  const { source, head, scopeCall } = params;
  const record = parseRecord(source.content);
  const inherited = source.sourceRef.startsWith(INHERITED_PREFIX);
  if (record?.kind !== SOURCE_KIND || typeof record.resultRef !== "string" ||
      source.sourceRef !== (inherited ? INHERITED_PREFIX : SOURCE_PREFIX) + record.resultRef)
    throw new CompactionSourceInvariantError("context_compaction_dependency_source_invalid", source.sourceRef);
  const consumers = scopeCall ? [scopeCall] : head.state.calls;
  const resultRef = record.resultRef;
  const owner = consumers.find((call) => {
    if (!head.state.calls.includes(call)) return false;
    if (call.roleId === "planner") return !inherited && call.dependencyResultRefs.includes(resultRef) &&
      hasSuperContextContract(head.policy.authority, "delegated.planner");
    if (call.roleId !== "worker" || !hasSuperContextContract(head.policy.authority, "delegated.worker")) return false;
    const direct = call.dependencyResultRefs.includes(resultRef);
    if (!inherited) return direct;
    if (direct) return false;
    return call.dependencyResultRefs.some((ref) => head.state.results.find((result) => result.resultRef === ref)
      ?.workerReportBinding?.dependencies.some((entry) => entry.resultRef === resultRef));
  });
  if (!owner)
    throw new CompactionSourceInvariantError("context_compaction_dependency_source_unselected", source.sourceRef);
  const canonical = inherited ? projectSelectedDependencyResultSources(head, owner).find((entry) => entry.sourceRef === source.sourceRef)
    : createDependencyResultSource(requireSelectedDependencyResult(head, owner, resultRef));
  if (!canonical)
    throw new CompactionSourceInvariantError("context_compaction_dependency_source_unselected", source.sourceRef);
  if (canonical.content !== source.content || canonical.sourceFingerprint !== source.sourceFingerprint)
    throw new CompactionSourceInvariantError("context_compaction_dependency_source_changed", source.sourceRef);
}

function requireSelectedDependencyResult(head: RoleCallLedgerHead, call: RoleCallFrame, resultRef: string): RoleCallResult {
  const result = head.state.results.find((candidate) => candidate.resultRef === resultRef);
  const producer = head.state.calls.find((candidate) => candidate.callId === result?.producerCallId);
  if (!result || !producer || !isBoundDependencyProducer(head, call, producer) ||
      producer.status !== "completed" ||
      producer.resultRef !== resultRef || producer.roleId !== result.roleId)
    throw new CompactionSourceInvariantError("context_compaction_dependency_lineage_invalid", dependencyResultSourceRef(resultRef));
  return result;
}

/** Only the active role's bound SUPER projection may select dependency sources. */
export function scanDependencyResultSources(
  message: ChatMessage, overrides: ReadonlyMap<string, SemanticCompactionSource>, selection: DependencySelection,
): readonly SemanticCompactionSource[] {
  const isPlanner = "role" in selection;
  const carrier = isPlanner ? readPlannerDependencyCarrier(message, selection) : readWorkerDependencyCarrier(message);
  if (!carrier) return [];
  const canonical = isPlanner ? selection.sourceMap() : overrides;
  const sources = new Map<string, SemanticCompactionSource>();
  function scan(dependency: JsonRecord, inherited: boolean) {
    const source = requireVisibleDependencySource(dependency, canonical, inherited);
    if (!isPlanner && !selection.sources.some((candidate) => candidate.sourceRef === source.sourceRef && candidate.content === source.content))
      throw new CompactionSourceInvariantError("context_compaction_dependency_source_unselected", source.sourceRef);
    if (dependency.summaryProjection === undefined) sources.set(source.sourceRef, source);
  }
  for (const dependency of carrier.dependencies) {
    if (typeof dependency.resultRef !== "string") continue;
    scan(dependency, false);
    if (!isPlanner) for (const row of inheritedRows(dependency, selection)) scan(row, true);
  }
  return [...sources.values()];
}

/** The digest stays in its existing checkpoint lane; the assignment retains a reference. */
export function projectDependencyResultCheckpointMessage(
  message: ChatMessage, checkpoint: SemanticCompactionCheckpoint, overrides: ReadonlyMap<string, SemanticCompactionSource>,
  selection: DependencySelection,
): ChatMessage | undefined {
  const isPlanner = "role" in selection;
  const carrier = isPlanner ? readPlannerDependencyCarrier(message, selection) : readWorkerDependencyCarrier(message);
  if (!carrier || message.role !== "user") return undefined;
  const canonical = isPlanner ? selection.sourceMap() : overrides;
  const covered = new Map(checkpoint.sourceDigests.map((digest) => [digest.sourceRef, digest.sourceFingerprint]));
  let changed = false;
  function project(dependency: JsonRecord, inherited: boolean): JsonRecord {
    const source = requireVisibleDependencySource(dependency, canonical, inherited);
    if (isPlanner && dependency.summaryProjection !== undefined && asRecord(dependency.summaryProjection)?.scopeId !== checkpoint.scopeId)
      throw new CompactionSourceInvariantError("context_compaction_dependency_projection_invalid", source.sourceRef);
    const fingerprint = covered.get(source.sourceRef);
    if (fingerprint === undefined && dependency.summaryProjection !== undefined)
      throw new CompactionSourceInvariantError("context_compaction_dependency_checkpoint_missing", source.sourceRef);
    if (fingerprint === undefined) return dependency;
    if (fingerprint !== source.sourceFingerprint)
      throw new CompactionSourceInvariantError("context_compaction_dependency_checkpoint_mismatch", source.sourceRef);
    changed = true;
    return { ...dependency, summary: COMPACTED_SUMMARY, summaryProjection: {
      kind: "semantic_checkpoint", scopeId: checkpoint.scopeId,
      sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint,
      omissionMeaning: "partial_summary_not_original_body_or_completion",
    } };
  }
  const dependencyResults = carrier.dependencies.map((dependency) => {
    if (typeof dependency.resultRef !== "string") return dependency;
    const projected = project(dependency, false);
    if (isPlanner) return projected;
    const inherited = inheritedRows(dependency, selection);
    if (!inherited.length) return projected;
    return { ...projected, inheritedReportEvidence: inherited.map((row) => project(row, true)) };
  });
  if (!changed) return undefined;
  const updated = Object.freeze({ ...message, content: carrier.prefix + JSON.stringify({ ...carrier.record, dependencyResults }) });
  if (isPlanner) bindProjectedPlannerDependencyAssignment(updated, selection);
  return updated;
}

function inheritedRows(dependency: JsonRecord, sidecar: SuperWorkerCompactionSidecar): readonly JsonRecord[] {
  const rows = dependency.inheritedReportEvidence;
  if (rows === undefined) return [];
  if (!Array.isArray(rows) || !rows.length || !rows.every((row) => asRecord(row) && typeof row.resultRef === "string" &&
    Object.keys(row).every((field) => INHERITED_FIELDS.has(field))))
    throw new CompactionSourceInvariantError("context_compaction_dependency_source_invalid", String(dependency.resultRef));
  const root = sidecar.head.state.results.find((candidate) => candidate.resultRef === dependency.resultRef);
  for (const row of rows) {
    if (!root?.workerReportBinding?.dependencies.some((ref) => ref.resultRef === row.resultRef && ref.producerCallId === row.producerCallId))
      throw new CompactionSourceInvariantError("context_compaction_dependency_source_unselected", INHERITED_PREFIX + row.resultRef);
  }
  return rows;
}

function requireVisibleDependencySource(dependency: JsonRecord, overrides: ReadonlyMap<string, SemanticCompactionSource>, inherited: boolean): SemanticCompactionSource {
  const sourceRef = (inherited ? INHERITED_PREFIX : SOURCE_PREFIX) + dependency.resultRef;
  const source = overrides.get(sourceRef);
  const canonical = source ? parseRecord(source.content) : undefined;
  if (!source || canonical?.kind !== SOURCE_KIND || canonical.resultRef !== dependency.resultRef ||
      canonical.producerCallId !== dependency.producerCallId || canonical.roleId !== dependency.roleId ||
      canonical.outcome !== dependency.outcome)
    throw new CompactionSourceInvariantError("context_compaction_dependency_source_changed", sourceRef);
  if (dependency.summaryProjection === undefined && dependency.summary !== canonical.summary)
    throw new CompactionSourceInvariantError("context_compaction_dependency_source_changed", sourceRef);
  if (dependency.summaryProjection === undefined) return source;
  const projection = asRecord(dependency.summaryProjection);
  if (dependency.summary !== COMPACTED_SUMMARY || projection?.kind !== "semantic_checkpoint" ||
      typeof projection.scopeId !== "string" || projection.sourceRef !== sourceRef ||
      projection.sourceFingerprint !== source.sourceFingerprint)
    throw new CompactionSourceInvariantError("context_compaction_dependency_projection_invalid", sourceRef);
  return source;
}

export function readWorkerDependencyCarrier(message: ChatMessage): Carrier | undefined {
  if (message.role !== "user") return undefined;
  const prefix = message.content.startsWith(PAYLOAD_PREFIX) ? PAYLOAD_PREFIX : "";
  const record = parseRecord(message.content.slice(prefix.length));
  if (!record || (prefix ? !record.worker : !CARRIER_KINDS.has(String(record.kind)))) return undefined;
  if (!Array.isArray(record.dependencyResults)) return undefined;
  return { prefix, record, dependencies: record.dependencyResults.filter((entry): entry is JsonRecord => asRecord(entry) !== undefined) };
}

function parseRecord(content: string): JsonRecord | undefined {
  try { return asRecord(JSON.parse(content)); } catch { return undefined; }
}

function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : undefined;
}
