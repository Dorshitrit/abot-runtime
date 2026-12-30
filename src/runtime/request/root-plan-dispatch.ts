import {
  resolveRoleActivationBudget,
  type RoleCallFrame,
  type RoleCallLedgerHead,
  type RoleCallPlanBinding,
  type RoleCallPlanDefinition,
  type RoleCallPlanItemState,
  type RoleChildReturnContext,
} from "../orchestration/role-calls/index.js";
import { isSupervisorPlanOwner } from "../orchestration/role-calls/supervisor-plan.js";
import type { RootActivation } from "./root-execution-contracts.js";

/** Each item needs one child call and one return to the root. */
export function remainingRootWorkerCalls(head: RoleCallLedgerHead, root: RoleCallFrame): number {
  const { state, policy } = head;
  if (!isSupervisorPlanOwner(state, root, policy)) return 0;
  if (root.depth >= policy.limits.maxDepth) return 0;
  const budget = resolveRoleActivationBudget(state, policy);
  const plan = state.plans.find(({ definition }) => definition.plannerCallId === root.callId);
  return Math.max(0, Math.min(
    policy.limits.maxCalls - state.calls.length,
    // Retired items without a child still occupy definition slots.
    policy.limits.maxCalls - (plan?.definition.items.length ?? 0),
    budget.maximumAcceptedActivationsPerCall - root.activationCount,
  ));
}

/** Follow-ups append to the same progress ledger. Settled items are never redeclared. */
export function bindRootPlanBatch(head: RoleCallLedgerHead, binding: RoleCallPlanBinding): RoleCallPlanBinding {
  if (binding.mode !== "declare") throw new Error("root_plan_proposal_invalid");
  if (!head.state.plans.some(({ definition }) => definition.plannerCallId === head.state.rootCallId)) {
    return binding;
  }
  return {
    mode: "extend",
    extension: binding.plan,
    selectedItemIndexes: binding.selectedItemIndexes,
  };
}

/** Only a matching canonical return, including one resumed after approval,
 * can advance a committed ordered batch. No model is consulted here. */
export function nextRootPlanWorker(
  activation: RootActivation,
  resume: RoleChildReturnContext | undefined,
) {
  const { head, call } = activation;
  const plan = head.state.plans.find(({ definition }) => definition.plannerCallId === call.callId);
  if (!plan) return;
  const index = plan.itemStates.findIndex(({ status }) => status === "pending");
  if (index < 0) return;
  const prior = plan.itemStates[index - 1];
  const previous = head.state.calls.find(({ callId }) => callId === prior?.childCallId);
  const next = plan.definition.items[index];
  if (
    !isNextPlanItemReady(next, prior) ||
    !isLastRootWorker(call, previous) ||
    !matchesPlanWorkerReturn(call, previous, resume)
  ) {
    throw new Error("root_plan_worker_return_mismatch");
  }
  return {
    ...activation,
    decisionSteeringVersion: previous.workerSteeringVersion,
    decision: {
      action: "invoke_role" as const,
      roleId: "worker" as const,
      objective: next.objective,
      ...(next.workerCapabilityScope ? { workerCapabilityScope: next.workerCapabilityScope } : {}),
      plannerPlan: { mode: "select" as const, itemIds: [next.itemId] },
    },
  };
}

function isNextPlanItemReady(
  next: RoleCallPlanDefinition["items"][number] | undefined,
  prior: RoleCallPlanItemState | undefined,
): boolean {
  if (!next || next.workerCapabilityScope === undefined) return false;
  if (!prior) return false;
  return prior.status === "done" || prior.status === "blocked";
}

function isLastRootWorker(
  root: RoleCallFrame,
  previous: RoleCallFrame | undefined,
): previous is RoleCallFrame & { workerSteeringVersion: number } {
  if (previous?.roleId !== "worker") return false;
  if (previous.parentCallId !== root.callId) return false;
  if (previous.callId !== root.childCallIds.at(-1)) return false;
  return previous.workerSteeringVersion !== undefined;
}

function matchesPlanWorkerReturn(
  root: RoleCallFrame,
  previous: RoleCallFrame,
  resume: RoleChildReturnContext | undefined,
): boolean {
  if (resume?.callerCallId !== root.callId) return false;
  if (resume.invocationAttempt !== root.activationCount) return false;
  if (resume.returnedChildCallId !== previous.callId) return false;
  return resume.returnedResultRef === previous.resultRef;
}
