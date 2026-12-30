import { MODEL_STEPS } from "../../../shared/model-steps.js";
import type { MemoryCandidate } from "../../long-term-memory/contracts.js";
import type { MemoryRecallDecision } from "../memory-recall-decision.js";
import type { SkillReadDecision } from "../skill-read-decision.js";
import type { SupervisorSkillAuthoringSelection } from "../supervisor-skill-authoring/contract.js";
import {
  isRuntimeDelegateRoleId,
  RUNTIME_DELEGATE_ROLE_IDS,
  RUNTIME_ROOT_ROLE_ID,
  type RuntimeDelegateRoleId,
} from "../../orchestration/roles.js";
import type {
  RoleChildReturnContext,
  RoleCallWorkerCapabilityScope,
  RoleCallPlanBinding,
} from "../../orchestration/role-calls/index.js";

export const SUPERVISOR_DECISION_MODEL_STEP = MODEL_STEPS.SUPERVISOR_DECISION;

export const SUPERVISOR_ROLE_ID = RUNTIME_ROOT_ROLE_ID;
// Historical Planner and Reviewer returns still use RuntimeDelegateRoleId.
export const SUPERVISOR_DELEGATE_ROLE_IDS = Object.freeze(
  RUNTIME_DELEGATE_ROLE_IDS.filter(isSupervisorDecisionRoleId),
);
export type SupervisorDecisionRoleId = Exclude<RuntimeDelegateRoleId, "reviewer" | "planner">;

export function supervisorPlanCapacity(
  roles: readonly RuntimeDelegateRoleId[] = SUPERVISOR_DELEGATE_ROLE_IDS,
  remainingRoleCalls?: number,
): number {
  if (!roles.includes("worker")) return 0;
  if (remainingRoleCalls === undefined || !Number.isSafeInteger(remainingRoleCalls)) return 0;
  return Math.max(0, remainingRoleCalls);
}

export function selectSupervisorDecisionRoles(
  registered: readonly RuntimeDelegateRoleId[] = SUPERVISOR_DELEGATE_ROLE_IDS,
): readonly SupervisorDecisionRoleId[] {
  return SUPERVISOR_DELEGATE_ROLE_IDS.filter((role) => registered.includes(role));
}

export const SUPERVISOR_DECISION_ACTIONS = Object.freeze([
  "respond",
  "invoke_role",
] as const);
export const SUPERVISOR_ACKNOWLEDGEMENT_MAX_LENGTH = 220;
export const SUPERVISOR_TITLE_MAX_LENGTH = 80;
export const SUPERVISOR_OBJECTIVE_MAX_LENGTH = 8_192;
export const SUPERVISOR_DECISION_PHASES = Object.freeze([
  "presentation",
  "skill_selection",
  "skill_authoring",
  "procedure_gate",
  "delegation",
  "routing",
] as const);

export type SupervisorDelegateRoleId = RuntimeDelegateRoleId;

export type SupervisorRespondDecision = Readonly<{
  action: "respond";
  responseRecommendation?: string;
  acknowledgement?: string;
  title?: string;
}>;

export type SupervisorDecisionPhase =
  (typeof SUPERVISOR_DECISION_PHASES)[number];

type SupervisorInvokeRoleDecisionBase = Readonly<{
  action: "invoke_role";
  objective: string;
  acknowledgement?: string;
  title?: string;
}>;

export type SupervisorInvokeRoleDecision =
  | Readonly<
      SupervisorInvokeRoleDecisionBase & {
        roleId: "worker";
        plannerPlan?: Extract<RoleCallPlanBinding, { mode: "declare" }>;
        workerCapabilityScope?: RoleCallWorkerCapabilityScope;
      }
    >
  | Readonly<
      SupervisorInvokeRoleDecisionBase & {
        roleId: Exclude<SupervisorDecisionRoleId, "worker">;
      }
    >;

export type SupervisorDecision =
  | MemoryRecallDecision
  | SkillReadDecision
  | SupervisorRespondDecision
  | SupervisorInvokeRoleDecision
  | (SupervisorSkillAuthoringSelection & Readonly<{ acknowledgement?: string; title?: string }>);

export type SupervisorDecisionOutcome = Readonly<{
  decision: SupervisorDecision;
  steeringVersion: number;
  /** Accepted authoring for this activation only; never part of the role ledger. */
  memoryCandidates?: readonly MemoryCandidate[];
}>;

export type SupervisorRoutingDecision =
  | MemoryRecallDecision
  | SupervisorRespondDecision
  | SupervisorInvokeRoleDecision
  | Readonly<{ action: "author_skill"; acknowledgement?: never; title?: never }>;

export type SupervisorDecisionValidationStage =
  | "json_envelope"
  | "domain_parser";

export type SupervisorDecisionValidationIssue = Readonly<{
  code: string;
  path: string;
  message: string;
}>;

export type SupervisorRoutingDecisionParseResult =
  | Readonly<{ ok: true; decision: SupervisorRoutingDecision }>
  | Readonly<{
      ok: false;
      stage: SupervisorDecisionValidationStage;
      issues: readonly SupervisorDecisionValidationIssue[];
    }>;

export type SupervisorDecisionDiagnosticContext = Readonly<{
  requestId: string;
  modelStep: typeof SUPERVISOR_DECISION_MODEL_STEP;
  decisionPhase?: SupervisorDecisionPhase;
  rootCallId?: string;
  callId?: string;
  parentCallId?: string | null;
  depth?: number;
  invocationAttempt?: number;
}>;

export type SupervisorDecisionCallIdentity = Readonly<{
  rootCallId: string;
  callId: string;
  parentCallId: string | null;
  depth: number;
  invocationAttempt: number;
}>;

export type SupervisorResumeContext = RoleChildReturnContext;

export function isSupervisorDecisionRoleId(
  value: unknown,
): value is SupervisorDecisionRoleId {
  return isRuntimeDelegateRoleId(value) && value !== "reviewer" && value !== "planner";
}

export function isSupervisorDelegateRoleId(
  value: unknown,
): value is SupervisorDelegateRoleId {
  return isRuntimeDelegateRoleId(value);
}
