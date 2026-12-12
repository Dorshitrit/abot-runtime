import type {
  RoleCallChildReturnCommit,
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import type { PlannerDecisionPlanContext } from "./contracts.js";

/** The original dispatch already bound the directory, steering version and ordered plan. */
export function dispatchNextPlannedWorker(
  head: RoleCallLedgerHead,
  planner: RoleCallFrame,
  plan: PlannerDecisionPlanContext,
  returned?: RoleCallChildReturnCommit,
) {
  if (plan.mode !== "select" || !plan.childInvocationAvailable) return;
  const next = plan.pendingItems[0];
  if (!next || next.workerCapabilityScope === undefined) return;
  if (!returned || returned.head !== head || returned.effect.callerCallId !== planner.callId) {
    throw new Error("planner_child_resume_source_mismatch");
  }
  const previous = head.state.calls.find((call) => call.callId === returned.effect.childCallId);
  const workingDirectory = planner.workingDirectory ?? previous?.workingDirectory;
  if (!previous || !workingDirectory) throw new Error("planner_dispatch_assignment_missing");
  return {
    kind: "invoke_role" as const,
    roleId: "worker" as const,
    objective: next.objective,
    workingDirectory,
    workerSteeringVersion: previous.workerSteeringVersion ?? 0,
    ...(next.workerCapabilityScope ? { workerCapabilityScope: next.workerCapabilityScope } : {}),
    plannerPlan: { mode: "select" as const, itemIds: [next.itemId] },
  };
}
