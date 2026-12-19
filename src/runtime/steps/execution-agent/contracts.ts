import type { CapabilityDiscovery } from "../../orchestration/role-calls/capability-discovery.js";
import type { RootNestedOperationAdmission } from "../../request/root-contract.js";
import type { UserInteractionProposal } from "../../user-interactions/contracts.js";
import { MODEL_STEPS } from "../../../shared/model-steps.js";
import type { MemoryRecallDecision } from "../memory-recall-decision.js";
import type { SkillReadOffer } from "./skill-reading.js";
import type { ReferenceTextAction } from "../../capabilities/tool-availability.js";
import type { ExecutionResultLineSelection, ExecutionResultSearchSelection } from "./result-range-contract.js";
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
  "search_tools",
  "read_skills",
  "enter_code_mode",
  "respond",
  "blocked",
  "invoke_capability",
  "invoke_capabilities",
  "read_result_lines",
  "search_result_text",
  "run_notes",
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
  | (ExecutionAgentDecisionPresentation & { readonly action: "search_tools"; readonly query: string; readonly target?: string })
  | (ExecutionAgentDecisionPresentation & { readonly action: "enter_code_mode"; readonly operationIds: readonly string[] })
  | (ExecutionAgentDecisionPresentation & ExecutionResultLineSelection & { readonly action: "read_result_lines" })
  | (ExecutionAgentDecisionPresentation & ExecutionResultSearchSelection & { readonly action: "search_result_text" })
  | (ExecutionAgentDecisionPresentation & { readonly action: "run_notes"; readonly mode: "save" | "search"; readonly text: string })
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

/** The EA applies input-only actions before returning a decision to the kernel. */
export type ExecutionAgentKernelDecision = Exclude<
  ExecutionAgentDecision,
  { action: "search_tools" | "enter_code_mode" | "read_result_lines" | "search_result_text" | "run_notes" }
>;

export type ExecutionAgentResolvedDecision =
  | (ExecutionAgentDecisionPresentation & Pick<ExecutionAgentDecision, "interaction" | "workPlan"> & {
      readonly action: "discover_capabilities"; readonly catalogGroupIds: readonly string[]; readonly discovery: CapabilityDiscovery;
    })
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
  nestedOperationAdmission?: RootNestedOperationAdmission;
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
      repairReference?: string;
      issues: readonly ExecutionAgentDecisionValidationIssue[];
    }>;

export type ExecutionAgentDecisionContractOptions = Readonly<{
  allowToolSearch?: boolean;
  searchTargetDescription?: string;
  referenceAction?: ReferenceTextAction;
  skillRead?: SkillReadOffer;
  /** Eligible reads offered for entry on this decision only. Omitted while authoring the script. */
  codeModeEntryOperationIds?: readonly string[];
  /** Underlying reads selected for the active script. */
  codeModeOperationIds?: readonly string[];
  allowResultRange?: boolean;
  /** Internal validation only. Applies to one already replayed selection in the current step. */
  replayedResultSelection?: string;
  allowRunNotes?: boolean;
  workPlan?: ExecutionWorkPlanOptions;
  capabilities?: readonly CapabilityDescriptor[];
  eligibleControlsEvidenceExecutionIds?: readonly string[];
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
