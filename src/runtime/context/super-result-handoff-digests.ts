import type { RoleCallFrame, RoleCallLedgerHead, RoleCallResult } from "../orchestration/role-calls/contracts.js";
import { resolveWorkerReportDependencies } from "../orchestration/role-calls/worker-report-lineage.js";
import type { SemanticCompactionCheckpoint, SemanticCompactionDigest } from "./semantic-compaction/contracts.js";
import type { RequestContextCompactionStore } from "./semantic-compaction/store.js";
import { dependencyResultSourceRef } from "./semantic-compaction/super-dependency-result-source.js";
import { assertSuperCompactionCheckpointIntegrity } from "./semantic-compaction/super-source-integrity.js";
import { RETAINED_PREFIX, RETAINED_SUFFIX } from "./super-compaction/checkpoint-excerpts.js";
import { hasSuperContextContract } from "./super-context-policy.js";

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
    return producer.parentCallId === call.parentCallId && call.dependencyResultRefs.includes(result.resultRef);
  });
  const inherited = call.roleId === "worker" ? resolveWorkerReportDependencies(head.state, selected) : [];
  const owners = new Map([...selected, ...inherited].map(result => [result.producerCallId, result]));
  const checkpoints = store.findByCallIds([...owners.keys()]).filter(checkpoint => {
    const owner = owners.get(checkpoint.callId);
    if (!owner || checkpoint.callId === call.callId || checkpoint.sourceRevision >= head.revision) return false;
    return !owner.receipt || checkpoint.sourceRevision <= owner.receipt.sourceRevision;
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
