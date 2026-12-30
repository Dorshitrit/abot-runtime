import { isDeepStrictEqual } from "node:util";
import type { ModelStep } from "../../shared/model-steps.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { resolveWorkerReportDependencies } from "../orchestration/role-calls/worker-report-lineage.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionDigest } from "./semantic-compaction/contracts.js";
import type { RequestContextCompactionStore } from "./semantic-compaction/store.js";
import { dependencyResultSourceRef } from "./semantic-compaction/super-dependency-result-source.js";
import { assertSuperCompactionCheckpointIntegrity } from "./semantic-compaction/super-source-integrity.js";
import { RETAINED_PREFIX, RETAINED_SUFFIX } from "./super-compaction/checkpoint-excerpts.js";
import { hasSuperContextContract } from "./super-context-policy.js";
import { delegatedResultRefs, isBoundDependencyProducer } from "../orchestration/role-calls/dependency-scope.js";
import { SEMANTIC_COMPACTION_EVIDENCE_SCOPE } from "./semantic-compaction/evidence-scope.js";

// Compacted dependencies have no worker_result_summary pointer. Only the
// intact, still applicable checkpoint can prove equality in that case.
export function createStoredCheckpointMatcher(
  head: RoleCallLedgerHead, context: { store: RequestContextCompactionStore; prompt: string; consumer: ModelStep },
) {
  const { store, prompt, consumer } = context;
  return (checkpoint: Record<string, unknown>): boolean => {
    if (typeof checkpoint.callId !== "string") return false;
    const stored = store.findByCallIds([checkpoint.callId]).find(c => c.scopeId === checkpoint.scopeId);
    if (!stored || !stored.allowedConsumers.includes(consumer) ||
        !isDeepStrictEqual(checkpoint, { ...stored, evidenceScope: SEMANTIC_COMPACTION_EVIDENCE_SCOPE })) return false;
    assertSuperCompactionCheckpointIntegrity({ head, store, prompt, requestId: head.state.requestId, checkpoint: stored });
    return true;
  };
}

type HandoffLookup = (result: RoleCallResult) => SemanticCompactionDigest | undefined;

/** A prior consumer's source digest may cross a handoff only when the recipient
 * independently owns that result view. The prior assignment and continuation stay local. */
export function createSuperResultHandoffDigestLookup(
  head: RoleCallLedgerHead, call: RoleCallFrame, store: RequestContextCompactionStore | undefined, prompt: string,
): HandoffLookup {
  if (!store || !isActiveSuperHandoffConsumer(head, call)) return () => undefined;
  let lookup: HandoffLookup | undefined;
  return result => {
    lookup ??= indexHandoffDigests(head, call, store, prompt);
    return lookup(result);
  };
}

function isActiveSuperHandoffConsumer(head: RoleCallLedgerHead, call: RoleCallFrame): boolean {
  if (call.roleId !== "planner" && call.roleId !== "worker") return false;
  if (!hasSuperContextContract(head.policy.authority, "delegated." + call.roleId)) return false;
  return head.state.phase === "running" && head.state.activeCallId === call.callId &&
    call.status === "active" && head.state.calls.includes(call);
}

function indexHandoffDigests(
  head: RoleCallLedgerHead, call: RoleCallFrame, store: RequestContextCompactionStore, prompt: string,
): HandoffLookup {
  const producers = new Map(head.state.calls.map(frame => [frame.callId, frame]));
  const selected = head.state.results.filter(result => {
    const producer = producers.get(result.producerCallId);
    if (!producer || producer.status !== "completed" || producer.resultRef !== result.resultRef ||
        producer.roleId !== result.roleId) return false;
    if (call.roleId === "planner" && producer.parentCallId === call.callId)
      return call.childCallIds.includes(producer.callId);
    return isBoundDependencyProducer(head, call, producer);
  });
  const inherited = call.roleId === "worker" ? resolveWorkerReportDependencies(head.state, selected) : [];
  const owners = new Map([...selected, ...inherited].map(result => [result.producerCallId, result]));
  const caller = call.parentCallId ? producers.get(call.parentCallId) : undefined;
  const delegated = new Set(caller ? delegatedResultRefs(head.policy.authority, caller, call.roleId) : []);
  const sources = [...owners.keys()];
  if (caller && delegated.size) sources.push(caller.callId);
  const checkpoints = store.findByCallIds(sources).filter(checkpoint => {
    const owner = owners.get(checkpoint.callId);
    if (checkpoint.callId === call.callId || checkpoint.sourceRevision >= head.revision) return false;
    if (checkpoint.callId === call.parentCallId) return delegated.size > 0;
    return !!owner && (!owner.receipt || checkpoint.sourceRevision <= owner.receipt.sourceRevision);
  }).sort((a, b) => b.sourceRevision - a.sourceRevision);

  // Child-return envelopes additionally contain the producer's assignment and scope.
  // Direct result views can reuse canonical dependencies. Summary-only inherited rows
  // can reuse only the narrower inherited envelope.
  const bySource = new Map<string, RoleCallResult>();
  for (const result of selected) bySource.set(dependencyResultSourceRef(result.resultRef), result);
  for (const result of [...selected, ...inherited]) bySource.set("inherited-dependency-result:" + result.resultRef, result);

  type Match = { checkpoint: SemanticCompactionCheckpoint; digest: SemanticCompactionDigest };
  const matches = new Map<RoleCallResult, Match[]>();
  for (const checkpoint of checkpoints) {
    for (const { sourceRef, sourceFingerprint, digest } of checkpoint.sourceDigests) {
      const result = bySource.get(sourceRef);
      if (!result) continue;
      // A Planner's continuation is private. Reuse only an independently
      // assigned result's digest, never an inherited or unrelated entry.
      if (checkpoint.callId === call.parentCallId &&
          (!delegated.has(result.resultRef) || sourceRef !== dependencyResultSourceRef(result.resultRef))) continue;
      const candidates = matches.get(result) ?? [];
      candidates.push({ checkpoint, digest: Object.freeze({ sourceRef, sourceFingerprint, digest }) });
      matches.set(result, candidates);
    }
  }
  const verified = new Set<SemanticCompactionCheckpoint>();
  const resolved = new Map<RoleCallResult, SemanticCompactionDigest | undefined>();
  return result => {
    if (resolved.has(result)) return resolved.get(result);
    const digest = matches.get(result)?.find(match => {
      if (!verified.has(match.checkpoint)) {
        assertSuperCompactionCheckpointIntegrity({ head, store, prompt, requestId: head.state.requestId, checkpoint: match.checkpoint });
        verified.add(match.checkpoint);
      }
      // A checkpoint may keep a short source verbatim. That source is still raw.
      const row = match.digest;
      if (!row.digest.startsWith(RETAINED_PREFIX)) return true;
      const original = store.materializeSource(row.sourceRef, row.sourceFingerprint)!;
      return row.digest !== RETAINED_PREFIX + original.content + RETAINED_SUFFIX;
    })?.digest;
    resolved.set(result, digest);
    return digest;
  };
}
