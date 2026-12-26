import type { ChatMessage } from "../../model-gateway/types.js";
import { hasSuperContextContract } from "./super-context-policy.js";
import type { ExecutionPolicyAuthoritySnapshot, RoleCallFrame, RoleCallLedgerHead } from "../orchestration/role-calls/contracts.js";
import type { RoleCallDependencyResult } from "../orchestration/role-calls/dependency-results.js";
import type { SemanticCompactionCheckpoint } from "./semantic-compaction/contracts.js";
import { createCapabilityResultCompactionSource } from "./capability-result-compaction-source.js";
import { projectSelectedDependencyObservations } from "./super-dependency-observation-lineage.js";
import type { RequestToolResult } from "./request-tool-results.js";
export { projectSelectedDependencyObservations } from "./super-dependency-observation-lineage.js";

export type DependencyObservations = Readonly<{ observations?: readonly RequestToolResult[] }>;
type DependencyProjection = RoleCallDependencyResult & Readonly<{ semanticCheckpoints?: readonly SemanticCompactionCheckpoint[] }>;

/** Enriches only the canonical selected SUPER dependency lane; storage stays in the ledger. */
export function projectSuperDependencyObservations<T extends DependencyProjection>(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  dependencies: readonly T[],
): readonly (T & DependencyObservations)[] {
  const eligible = projectSelectedDependencyObservations(head, call, undefined, "storage");
  if (eligible.length === 0) return dependencies;
  const sources = new Map(eligible.map((result) => [result.executionId, createCapabilityResultCompactionSource(result)]));
  const represented = new Set<string>();
  for (const dependency of dependencies) {
    for (const checkpoint of dependency.semanticCheckpoints ?? []) {
      for (const digest of checkpoint.sourceDigests) {
        if (sources.get(digest.sourceRef)?.sourceFingerprint === digest.sourceFingerprint) represented.add(digest.sourceRef);
      }
    }
  }
  let changed = false;
  const projected = dependencies.map((dependency) => {
    const observations = projectSelectedDependencyObservations(head, call, dependency.resultRef)
      .filter((result) => !represented.has(result.executionId));
    if (observations.length === 0) return dependency;
    changed = true;
    for (const result of observations) represented.add(result.executionId);
    return Object.freeze({ ...dependency, observations: Object.freeze(observations) });
  });
  return changed ? Object.freeze(projected) : dependencies;
}

/** Supplied payload data must match the selected canonical execution bytes exactly. */
export function assertBoundDependencyObservations(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  dependencies: readonly (RoleCallDependencyResult & DependencyObservations)[],
): void {
  for (const dependency of dependencies) {
    const observations = (dependency as RoleCallDependencyResult & DependencyObservations).observations;
    if (observations === undefined) continue;
    const canonical = new Map(projectSelectedDependencyObservations(head, call, dependency.resultRef)
      .map((result) => [result.executionId, createCapabilityResultCompactionSource(result)]));
    if (!Array.isArray(observations) || observations.length === 0) throw new Error("worker_dependency_observations_invalid");
    const seen = new Set<string>();
    for (const observation of observations) {
      const source = createCapabilityResultCompactionSource(observation);
      if (seen.has(source.sourceRef) || canonical.get(source.sourceRef)?.content !== source.content || JSON.stringify(observation) !== source.content)
        throw new Error("worker_dependency_observations_invalid");
      seen.add(source.sourceRef);
    }
  }
}

/** target_only keeps its existing selected-target boundary, even with sibling observations. */
export function projectPayloadDependencyObservationScope<T extends { contextScope?: string; dependencyResults?: readonly unknown[] }>(
  context: T,
  authority?: ExecutionPolicyAuthoritySnapshot,
): T {
  if (!authority || !hasSuperContextContract(authority, "delegated.worker")) return context;
  if (context.contextScope !== "target_only" || !context.dependencyResults) return context;
  let changed = false;
  const dependencyResults = context.dependencyResults.map((dependency) => {
    if (!dependency || typeof dependency !== "object" || !("observations" in dependency)) return dependency;
    const { observations: _observations, ...metadata } = dependency;
    changed = true;
    return Object.freeze(metadata);
  });
  return changed ? { ...context, dependencyResults: Object.freeze(dependencyResults) } : context;
}

export function isDependencyObservationList(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((result) => {
    if (!result || typeof result !== "object" || (result.outcome !== "succeeded" && result.outcome !== "failed")) return false;
    try { return createCapabilityResultCompactionSource(result).content === JSON.stringify(result); } catch { return false; }
  });
}

type WorkerAssignmentBinding = Readonly<{ callId: string; invocationAttempt: number }>;

export function parseSharedWorkerAssignment(
  content: string,
  binding: WorkerAssignmentBinding,
): Record<string, unknown> | undefined {
  let record: Record<string, unknown>;
  try { record = JSON.parse(content) as Record<string, unknown>; } catch { return undefined; }
  return record?.kind === "runtime_worker_assignment" &&
    record.callId === binding.callId && record.invocationAttempt === binding.invocationAttempt
    ? record : undefined;
}

/** Keep the task on standalone prompts. In shared context the assignment follows the evidence. */
export function projectUnsharedWorkerObjective(
  objective: string,
  binding: WorkerAssignmentBinding,
  sharedMessages?: readonly ChatMessage[],
): string | undefined {
  if (!sharedMessages) return objective;
  for (let i = sharedMessages.length - 1; i >= 0; i--) {
    const message = sharedMessages[i]!;
    if (message.role === "user" && parseSharedWorkerAssignment(message.content, binding)?.objective === objective)
      return undefined;
  }
  return objective;
}

/** Controls reuse identical dependency rows from their accepted Worker assignment. */
export function projectUnsharedSuperDependencyResults(
  dependencies: readonly (DependencyProjection & DependencyObservations)[],
  sharedMessages: readonly ChatMessage[],
  authority: ExecutionPolicyAuthoritySnapshot | undefined,
  binding: WorkerAssignmentBinding,
): readonly (DependencyProjection & DependencyObservations)[] {
  if (!authority || !hasSuperContextContract(authority, "delegated.worker")) return dependencies;
  if (dependencies.length === 0) return dependencies;
  const sharedBodies = new Set<string>();
  const shared = new Map<string, Set<string>>();
  for (const message of sharedMessages) {
    if (message.role !== "user") continue;
    const record = parseSharedWorkerAssignment(message.content, binding);
    if (!record || !Array.isArray(record.dependencyResults)) continue;
    for (const dependency of record.dependencyResults as (DependencyProjection & DependencyObservations)[]) {
      sharedBodies.add(JSON.stringify(dependency));
      const key = JSON.stringify([dependency.resultRef, dependency.producerCallId]);
      const represented = shared.get(key) ?? new Set<string>();
      for (const observation of dependency.observations ?? []) represented.add(JSON.stringify(observation));
      for (const row of dependency.inheritedReportEvidence ?? []) represented.add(JSON.stringify(row));
      shared.set(key, represented);
    }
  }
  let changed = false;
  const projected = dependencies.flatMap((dependency) => {
    if (sharedBodies.has(JSON.stringify(dependency))) { changed = true; return []; }
    if (!dependency.observations && !dependency.inheritedReportEvidence) return [dependency];
    const represented = shared.get(JSON.stringify([dependency.resultRef, dependency.producerCallId]));
    const unshared = (entry: unknown) => !represented?.has(JSON.stringify(entry));
    const observations = dependency.observations?.filter(unshared);
    const inherited = dependency.inheritedReportEvidence?.filter(unshared);
    if (observations?.length === dependency.observations?.length &&
        inherited?.length === dependency.inheritedReportEvidence?.length) return [dependency];
    changed = true;
    const { observations: _observations, inheritedReportEvidence: _inherited, ...metadata } = dependency;
    return [Object.freeze({ ...metadata,
      ...(observations?.length ? { observations: Object.freeze(observations) } : {}),
      ...(inherited?.length ? { inheritedReportEvidence: Object.freeze(inherited) } : {}) })];
  });
  return changed ? Object.freeze(projected) : dependencies;
}
