import { isDeepStrictEqual } from "node:util";
import { hasSuperContextContract } from "../../context/super-context-policy.js";
import { RUNTIME_ROOT_ROLE_ID } from "../roles.js";
import type {
  OpenChildRoleCallCommand,
  RoleCallFrame,
  RoleCallPlanItemState,
  RoleCallPlanState,
  RoleCallPolicy,
  RoleCallState,
} from "./contracts.js";
import { isUnboundRetiredPlanItem, latestRolePlanSteeringVersion } from "./plan-steering-retirement.js";

export function isSupervisorPlanOwner(
  state: RoleCallState,
  caller: RoleCallFrame,
  policy: RoleCallPolicy,
): boolean {
  if (caller.callId !== state.rootCallId || caller.roleId !== RUNTIME_ROOT_ROLE_ID) return false;
  return hasSuperContextContract(policy.authority, "supervisor");
}

/** A new ordered batch always opens its first Worker. Only the next queued
 * item can follow a prior Worker, under the same steering snapshot. */
export function isSupervisorPlanDispatch(
  state: RoleCallState,
  command: OpenChildRoleCallCommand,
  existing?: RoleCallPlanState,
): boolean {
  const binding = command.plannerPlan;
  if (!binding || command.roleId !== "worker" || command.workerSteeringVersion === undefined) return false;
  if (binding.mode === "select") return matchesNextAssignment(state, command, existing);
  if (existing && command.workerSteeringVersion < (latestRolePlanSteeringVersion(existing) ?? 0)) return false;
  if (binding.selectedItemIndexes.length !== 1 || binding.selectedItemIndexes[0] !== 0) return false;
  const items = binding.mode === "declare" ? binding.plan.items : binding.extension.items;
  if (items.some((item) => item.workerCapabilityScope === undefined)) return false;
  return isDeepStrictEqual(items[0]?.workerCapabilityScope, command.workerCapabilityScope ?? null);
}

function matchesNextAssignment(
  state: RoleCallState,
  command: OpenChildRoleCallCommand,
  existing?: RoleCallPlanState,
): boolean {
  const binding = command.plannerPlan;
  if (!existing || binding?.mode !== "select" || binding.itemIds.length !== 1) return false;
  const index = existing.itemStates.findIndex((item) => item.status === "pending");
  if (index < 1 || existing.itemStates[index]!.itemId !== binding.itemIds[0]) return false;
  const previousId = existing.itemStates[index - 1]!.childCallId;
  const previous = state.calls.find((call) => call.callId === previousId);
  if (previous?.workerSteeringVersion !== command.workerSteeringVersion) return false;
  return isDeepStrictEqual(existing.definition.items[index]!.workerCapabilityScope, command.workerCapabilityScope ?? null);
}

function matchesRetirementCause(
  item: RoleCallPlanItemState,
  prior: RoleCallPlanItemState | undefined,
  toolChangeCallId: string | undefined,
): boolean {
  if (item.retiredByToolChangeCallId !== toolChangeCallId) return false;
  if (toolChangeCallId !== undefined) return true;
  if (prior?.status !== "retired") return false;
  return prior.retiredBySteeringVersion === item.retiredBySteeringVersion;
}

/** Check the ordered prefix even on approval restore. Direct assignments
 * can precede a batch or follow a settled one, but cannot interrupt it. */
export function hasOrderedSupervisorProgress(
  state: RoleCallState,
  owner: RoleCallFrame,
  plan: RoleCallPlanState,
  policy: RoleCallPolicy,
): boolean {
  let lastChildIndex = -1;
  let pendingCount = 0;
  let assignedCount = 0;
  let priorVersion: number | undefined;
  let toolChangeCallId: string | undefined;
  let requiredBatches = 0;
  let inProgress = false;
  for (const [index, item] of plan.itemStates.entries()) {
    const scope = plan.definition.items[index]?.workerCapabilityScope;
    if (scope === undefined || !item) return false;
    const prior = plan.itemStates[index - 1];
    if (item.status === "pending" && (prior?.status === "retired" || toolChangeCallId !== undefined)) return false;
    if (item.status === "pending") {
      pendingCount += 1;
      continue;
    }
    if (pendingCount > 0 || inProgress) return false;
    if (isUnboundRetiredPlanItem(item)) {
      if (!matchesRetirementCause(item, prior, toolChangeCallId)) return false;
      continue;
    }
    if (!item.childCallId) return false;
    const childIndex = owner.childCallIds.indexOf(item.childCallId);
    if (childIndex <= lastChildIndex) return false;
    const child = state.calls.find((call) => call.callId === item.childCallId);
    if (child?.roleId !== "worker" || child.workerSteeringVersion === undefined) return false;
    if (!isDeepStrictEqual(scope, child.workerCapabilityScope ?? null)) return false;
    if (child.workerSteeringVersion < (prior?.retiredBySteeringVersion ?? priorVersion ?? 0)) return false;
    // A tool change ends the batch even if the next proposal uses the same steering version.
    const startsNewBatch =
      toolChangeCallId !== undefined ||
      childIndex !== lastChildIndex + 1 ||
      child.workerSteeringVersion !== priorVersion;
    if (startsNewBatch) requiredBatches += 1;
    const result = state.results.find(entry => entry.resultRef === child.resultRef);
    toolChangeCallId = result?.toolChangeRequested === true ? child.callId : undefined;
    if (toolChangeCallId && (item.status !== "blocked" || !scope || result?.outcome !== "failed" ||
        result.producerCallId !== toolChangeCallId)) return false;
    priorVersion = child.workerSteeringVersion;
    assignedCount += 1;
    lastChildIndex = childIndex;
    inProgress = item.status === "in_progress";
  }
  if (requiredBatches > plan.definition.version || assignedCount < plan.definition.version) return false;
  if (state.calls.length + pendingCount > policy.limits.maxCalls) return false;
  if (pendingCount === 0 && !inProgress) return true;
  if (owner.status === "completed" || lastChildIndex !== owner.childCallIds.length - 1) return false;
  return inProgress ? owner.status === "waiting_for_child" : owner.status === "active";
}
