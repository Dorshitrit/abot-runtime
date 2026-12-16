import { hasSuperContextContract } from "../../context/super-context-policy.js";
import type { ExecutionPolicyAuthoritySnapshot, RoleCallFrame, RoleCallLedgerHead } from "./contracts.js";

/** A Planner delegates only inputs already bound to this assignment. No ancestor scan. */
export function delegatedResultRefs(
  authority: ExecutionPolicyAuthoritySnapshot,
  caller: RoleCallFrame,
  childRole: string,
): readonly string[] {
  if (childRole !== "worker" || caller.roleId !== "planner") return [];
  if (!hasSuperContextContract(authority, "delegated.worker")) return [];
  return Array.isArray(caller.dependencyResultRefs) ? caller.dependencyResultRefs : [];
}

export function ownsDependencyProducer(
  authority: ExecutionPolicyAuthoritySnapshot,
  caller: RoleCallFrame,
  childRole: string,
  producer: RoleCallFrame,
  resultRef: string,
): boolean {
  if (producer.parentCallId === caller.callId)
    return caller.childCallIds.includes(producer.callId);
  if (producer.parentCallId !== caller.parentCallId || producer.callId === caller.callId) return false;
  return delegatedResultRefs(authority, caller, childRole).includes(resultRef);
}

/** Use the same edge check on the live ledger and on historical compaction sources. */
export function isBoundDependencyProducer(
  head: RoleCallLedgerHead,
  consumer: RoleCallFrame,
  producer: RoleCallFrame,
): boolean {
  if (!producer.resultRef || !consumer.dependencyResultRefs.includes(producer.resultRef)) return false;
  const caller = head.state.calls.find(call => call.callId === consumer.parentCallId);
  return !!caller && ownsDependencyProducer(head.policy.authority, caller, consumer.roleId, producer, producer.resultRef);
}
