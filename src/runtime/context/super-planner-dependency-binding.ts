import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../orchestration/role-calls/contracts.js";
import { isRecord } from "../validation/strict-record.js";
import { CompactionSourceInvariantError } from "./compaction-source-invariant.js";
import type { SemanticCompactionSource } from "./semantic-compaction/contracts.js";
import { hasSuperContextContract } from "./super-context-policy.js";

type AssignmentBinding = Readonly<{ head: RoleCallLedgerHead; call: RoleCallFrame; content: string }>;
const assignments = new WeakMap<ChatMessage, AssignmentBinding>();

/** Mint authority on the actual current-prompt message emitted by the Planner input owner. */
export function bindPlannerDependencyAssignment(
  message: ChatMessage, head: RoleCallLedgerHead | undefined, call: RoleCallFrame,
): void {
  if (!head || !call.dependencyResultRefs.length || !hasSuperContextContract(head.policy.authority, "delegated.planner")) return;
  if (message.role !== "user" || call.roleId !== "planner" || head.state.activeCallId !== call.callId || !head.state.calls.includes(call))
    throw new CompactionSourceInvariantError("context_compaction_dependency_consumer_invalid", call.callId);
  assignments.set(message, { head, call, content: message.content });
}

export type PlannerDependencySelection = Readonly<{
  role: "planner"; head: RoleCallLedgerHead; call: RoleCallFrame;
  sourceMap(): ReadonlyMap<string, SemanticCompactionSource>;
}>;

export function readPlannerDependencyCarrier(message: ChatMessage, selection: PlannerDependencySelection) {
  const bound = assignments.get(message);
  if (!bound) return undefined;
  const { head, call } = selection;
  if (message.role !== "user" || bound.head !== head || bound.call !== call || bound.content !== message.content)
    throw new CompactionSourceInvariantError("context_compaction_dependency_consumer_invalid", call.callId);
  let record: unknown;
  try { record = JSON.parse(message.content); } catch { /* Invalid bound assignment. */ }
  if (!isRecord(record) || record.kind !== "runtime_planner_assignment" || record.callId !== call.callId ||
      record.parentCallId !== call.parentCallId || record.invocationAttempt !== call.activationCount ||
      !Array.isArray(record.dependencyResults) || !record.dependencyResults.every(isRecord))
    throw new CompactionSourceInvariantError("context_compaction_dependency_consumer_invalid", call.callId);
  const dependencies = record.dependencyResults;
  if (dependencies.length !== call.dependencyResultRefs.length ||
      dependencies.some((row, index) => row.resultRef !== call.dependencyResultRefs[index]))
    throw new CompactionSourceInvariantError("context_compaction_dependency_consumer_invalid", call.callId);
  return { record, dependencies, prefix: "" };
}

export function bindProjectedPlannerDependencyAssignment(message: ChatMessage, selection: PlannerDependencySelection) {
  assignments.set(message, { head: selection.head, call: selection.call, content: message.content });
}
