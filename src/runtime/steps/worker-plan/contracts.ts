import type {
  RoleCallPlanBinding,
  RoleCallWorkerCapabilityScope,
} from "../../orchestration/role-calls/index.js";

export type WorkerPlanInvocation = Readonly<{
  objective: string;
  plannerPlan: Extract<RoleCallPlanBinding, { mode: "declare" }>;
  workerCapabilityScope?: RoleCallWorkerCapabilityScope;
}>;
