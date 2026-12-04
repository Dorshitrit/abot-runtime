import type { UserInteractionProposal } from "../../user-interactions/contracts.js";
import { MODEL_STEPS } from "../../../shared/model-steps.js";
import type { MemoryRecallDecision } from "../memory-recall-decision.js";
import type { MemoryCandidate } from "../../long-term-memory/contracts.js";
import type { ConversationMemoryAuthoringContext } from "../../long-term-memory/conversation-authoring/context.js";
import type {
  ExecutionWorkPlanOptions,
  ExecutionWorkPlanReport,
} from "./work-plan-contract.js";
import type {
  RoleCapabilitySelectionProjection,
  RoleCapabilitySelectionReconsiderationCause,
} from "../../orchestration/role-calls/index.js";
import {
  CAPABILITY_CATALOG_GROUP_COUNT_MAX,
  type CapabilityControls,
  type CapabilityDescriptor,
} from "../../orchestration/capability-adapters/index.js";

export const EXECUTION_AGENT_DECISION_MODEL_STEP =
  MODEL_STEPS.EXECUTION_DECISION;
export const EXECUTION_DECISION_MODEL_STEP =
  EXECUTION_AGENT_DECISION_MODEL_STEP;
export const EXECUTION_AGENT_RESPONSE_MODEL_STEP =
  MODEL_STEPS.EXECUTION_RESPONSE;

export const EXECUTION_AGENT_DECISION_ACTIONS = Object.freeze([
  "open_capability_scope",
  "respond",
  "blocked",
  "invoke_capability",
  "invoke_capabilities",
  "extend_capability_scope",
  "load_capabilities",
  "invoke_planner",
  "invoke_auditor",
] as const);

export const EXECUTION_AGENT_RESPONSE_MAX_LENGTH = 65_536;
export const EXECUTION_AGENT_OBJECTIVE_MAX_LENGTH = 8_192;
export const EXECUTION_AGENT_ACKNOWLEDGEMENT_MAX_LENGTH = 220;
export const EXECUTION_AGENT_TITLE_MAX_LENGTH = 80;
export const EXECUTION_AGENT_AUDIT_CRITERION_ID_MAX_LENGTH = 128;
export const EXECUTION_AGENT_AUDIT_CRITERION_COUNT_MAX = 32;
// Batch execution stays independently bounded as the available catalog grows.
export const EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX = 64;
export const EXECUTION_AGENT_CAPABILITY_SCOPE_GROUP_COUNT_MAX =
  CAPABILITY_CATALOG_GROUP_COUNT_MAX;

export type ExecutionAgentDecisionAction =
  (typeof EXECUTION_AGENT_DECISION_ACTIONS)[number];

export type ExecutionAgentDecisionPresentation = Readonly<{
  acknowledgement?: string;
  title?: string;
}>;

export type ExecutionAgentRespondDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "respond";
    /** Exact prevalidated short answer; absent keeps separate presentation. */
    response?: string;
    /** Assessed proposals bound to the same accepted direct response. */
    memoryCandidates?: readonly MemoryCandidate[];
  }
>;

export type ExecutionAgentOpenCapabilityScopeDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "open_capability_scope";
    catalogGroupIds: readonly string[];
  }
>;

export type ExecutionAgentExtendCapabilityScopeDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "extend_capability_scope";
    catalogGroupIds: readonly string[];
  }
>;

/** Loads full detail of authorized capabilities; it never executes or changes authority. */
export type ExecutionAgentLoadCapabilitiesDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "load_capabilities";
    capabilityIds: readonly string[];
  }
>;

export type ExecutionAgentBlockedDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "blocked";
    response: string;
  }
>;

export type ExecutionAgentCapabilityInvocation = Readonly<{
  capabilityId: string;
  /** Request-local bounded operation consumed by controls and payload authoring. */
  operationObjective?: string;
  /** Transient selection of canonical evidence for remaining-controls authoring. */
  controlsEvidenceExecutionIds?: readonly string[];
  /** Runtime-only mapping of the accepted operation for a payload capability. */
  authoringObjective?: string;
  selectionControls?: CapabilityControls;
  /** Present only when selection mechanically satisfies the full schema. */
  controls?: CapabilityControls;
}>;

export type ExecutionAgentInvokeCapabilityDecision = Readonly<
  ExecutionAgentDecisionPresentation &
    ExecutionAgentCapabilityInvocation & {
      action: "invoke_capability";
      workingDirectory?: string;
    }
>;

export type ExecutionAgentInvokeCapabilitiesDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "invoke_capabilities";
    invocations: readonly ExecutionAgentCapabilityInvocation[];
    workingDirectory?: string;
  }
>;

export type ExecutionAgentInvokePlannerDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "invoke_planner";
    objective: string;
  }
>;

export type ExecutionAgentInvokeAuditorDecision = Readonly<
  ExecutionAgentDecisionPresentation & {
    action: "invoke_auditor";
    criterionIds: readonly string[];
  }
>;

type ExecutionAgentAction =
  | MemoryRecallDecision
  | ExecutionAgentOpenCapabilityScopeDecision
  | ExecutionAgentExtendCapabilityScopeDecision
  | ExecutionAgentLoadCapabilitiesDecision
  | ExecutionAgentRespondDecision
  | ExecutionAgentBlockedDecision
  | ExecutionAgentInvokeCapabilityDecision
  | ExecutionAgentInvokeCapabilitiesDecision
  | ExecutionAgentInvokePlannerDecision
  | ExecutionAgentInvokeAuditorDecision;

export type ExecutionAgentDecision = ExecutionAgentAction &
  Readonly<{
    workPlan?: ExecutionWorkPlanReport;
    interaction?: UserInteractionProposal;
  }>;

/** Runtime-only transition emitted when controls refinement exhausts validation. */
export type ExecutionAgentReconsiderCapabilitySelectionDecision = Readonly<{
  action: "reconsider_capability_selection";
  selection: RoleCapabilitySelectionProjection;
  cause: RoleCapabilitySelectionReconsiderationCause;
  acknowledgement?: undefined;
  title?: undefined;
}>;

export type ExecutionAgentResolvedCapabilityInvocation = Readonly<
  Omit<
    ExecutionAgentCapabilityInvocation,
    "controls" | "operationObjective" | "controlsEvidenceExecutionIds"
  > & {
    controls: CapabilityControls;
  }
>;

/** The Execution Agent step applies loads itself; the kernel never receives one. */
export type ExecutionAgentKernelDecision = Exclude<
  ExecutionAgentDecision,
  { action: "load_capabilities" }
>;

export type ExecutionAgentResolvedDecision =
  | Exclude<
      ExecutionAgentKernelDecision,
      { action: "invoke_capability" | "invoke_capabilities" }
    >
  | (Omit<
      ExecutionAgentInvokeCapabilityDecision,
      keyof ExecutionAgentCapabilityInvocation
    > &
      ExecutionAgentResolvedCapabilityInvocation &
      Pick<ExecutionAgentDecision, "workPlan" | "interaction">)
  | (Omit<ExecutionAgentInvokeCapabilitiesDecision, "invocations"> & {
      invocations: readonly ExecutionAgentResolvedCapabilityInvocation[];
    } & Pick<ExecutionAgentDecision, "workPlan" | "interaction">)
  | ExecutionAgentReconsiderCapabilitySelectionDecision;

export type ExecutionAgentDecisionOutcome = Readonly<{
  decision: ExecutionAgentResolvedDecision;
  steeringVersion: number;
}>;

export type ExecutionAgentDecisionValidationStage =
  | "json_envelope"
  | "domain_parser";

export type ExecutionAgentDecisionValidationIssue = Readonly<{
  code: string;
  path: string;
  message: string;
}>;

export type ExecutionAgentDecisionParseResult =
  | Readonly<{ ok: true; decision: ExecutionAgentDecision }>
  | Readonly<{
      ok: false;
      stage: ExecutionAgentDecisionValidationStage;
      issues: readonly ExecutionAgentDecisionValidationIssue[];
    }>;

export type ExecutionAgentDecisionContractOptions = Readonly<{
  workPlan?: ExecutionWorkPlanOptions;
  capabilities?: readonly CapabilityDescriptor[];
  /** Authorized capabilities offered by ID and summary for load_capabilities. */
  loadableCapabilityIds?: readonly string[];
  eligibleControlsEvidenceExecutionIds?: readonly string[];
  capabilityCatalogGroupIds?: readonly string[];
  activeCapabilityCatalogGroupIds?: readonly string[] | null;
  maxBatchCapabilityExecutions?: number;
  includeAcknowledgement?: boolean;
  allowUserInteraction?: boolean;
  includeTitle?: boolean;
  allowRespond?: boolean;
  directResponseMaxLength?: number;
  directResponseMemoryAuthoring?: Readonly<{
    context?: ConversationMemoryAuthoringContext;
  }>;
  allowMemoryRecall?: boolean;
  allowPlanner?: boolean;
  allowAuditor?: boolean;
  availableAuditCriterionIds?: readonly string[];
  includeWorkingDirectory?: boolean;
}>;
