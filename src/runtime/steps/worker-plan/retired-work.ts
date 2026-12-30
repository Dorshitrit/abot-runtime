import type {
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";

/** Historical remainder is exact source data, never an automatic instruction to resume. */
export function projectRetiredWorkerPlanItems(
  head: RoleCallLedgerHead | undefined,
  call: RoleCallFrame,
) {
  const plan = head?.state.plans.find(
    (candidate) => candidate.definition.plannerCallId === call.callId,
  );
  if (!plan) return undefined;
  const retired = plan.itemStates.filter((item) =>
    item.status === "retired" && item.retiredBySteeringVersion !== undefined);
  if (retired.length === 0) return undefined;
  const version = Math.max(
    ...retired.map((item) => item.retiredBySteeringVersion!),
  );
  const ids = new Set(
    retired
      .filter((item) => item.retiredBySteeringVersion === version)
      .map((item) => item.itemId),
  );
  return Object.freeze({
    kind: "runtime_planner_retired_work_v1",
    authority: "canonical_runtime_state",
    purpose: "Exact previous remainder for the caller's steering decision.",
    presenceEffect:
      "Historical assignments only; neither pending work nor completion evidence. Resume none automatically.",
    steeringVersion: version,
    entries: plan.definition.items.filter((item) => ids.has(item.itemId)),
    omittedCount: 0,
  });
}
