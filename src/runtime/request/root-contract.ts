import type { CapabilityDiscovery } from "../orchestration/role-calls/capability-discovery.js";
import type { UserInteractionKind, UserInteractionProposal } from "../user-interactions/contracts.js";
import type { SupervisorSkillWriteSelection } from "../steps/supervisor-skill-authoring/contract.js";
import type { SkillReadDecision } from "../steps/skill-read-decision.js";
import type { ModelStep } from "../../shared/model-steps.js";
import type { ModelWorkPlanUpdate } from "../orchestration/role-calls/work-plan-contracts.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { MemoryRecallDecision } from "../steps/memory-recall-decision.js";
import type { RequestToolResultsView } from "../context/request-tool-results.js";
import type {
  ExecutionPolicyAuthoritySnapshot,
  RoleCallChildReturnCommit,
  RoleCallFrame,
  RoleCallLedger,
  RoleCallLedgerHead,
  RoleCallWorkerCapabilityScope,
  RoleCapabilitySelectionProjection,
  RoleCapabilitySelectionReconsiderationCause,
  RoleChildReturnContext,
} from "../orchestration/role-calls/index.js";
import type { RuntimeDelegateRoleId } from "../orchestration/roles.js";
import type { RoleExecutorRegistry } from "../orchestration/role-executors/index.js";
import type {
  WorkerCapabilityCatalogGroup,
  WorkerCapabilityControls,
} from "../orchestration/worker-capabilities/index.js";
import type { RequestRoleExecutionHandoff } from "./result.js";
import type { MemoryCandidate, RootAuthoredResponse } from "../long-term-memory/contracts.js";

export type RootContractCallIdentity = Readonly<{
  rootCallId: string;
  callId: string;
  parentCallId: string | null;
  depth: number;
  invocationAttempt: number;
}>;

type RootContractAction =
  | SkillReadDecision
  | MemoryRecallDecision
  | Readonly<{
      action: "prepare_skill_write";
      selection: SupervisorSkillWriteSelection;
      acknowledgement?: string;
      title?: string;
    }>
  | Readonly<{
      action: "respond";
      responseRecommendation?: string;
      responseRecommendationOrigin?: "skill_authoring_no_save";
      directResponse?: RootAuthoredResponse;
      acknowledgement?: string;
      title?: string;
    }>
  | Readonly<{
      action: "invoke_role";
      roleId: RuntimeDelegateRoleId;
      objective: string;
      acknowledgement?: string;
      title?: string;
      workingDirectory?: string;
      workerCapabilityScope?: RoleCallWorkerCapabilityScope;
    }>
  | Readonly<{
      action: "update_capability_scope";
      mode: "open" | "extend" | "discover";
      discovery?: CapabilityDiscovery;
      catalogGroupIds: readonly string[];
      acknowledgement?: string;
      title?: string;
    }>
  | Readonly<{
      action: "invoke_capability";
      keepToolIds?: readonly string[];
      capabilityId: string;
      intent?: string;
      authoringObjective?: string;
      controls: WorkerCapabilityControls;
      workingDirectory?: string;
      acknowledgement?: string;
      title?: string;
    }>
  | Readonly<{
      action: "invoke_capabilities";
      keepToolIds?: readonly string[];
      invocations: readonly Readonly<{
        capabilityId: string;
        intent?: string;
        authoringObjective?: string;
        controls: WorkerCapabilityControls;
      }>[];
      workingDirectory?: string;
      acknowledgement?: string;
      title?: string;
    }>
  | Readonly<{
      action: "blocked";
      response: string;
      acknowledgement?: string;
      title?: string;
    }>
  | Readonly<{
      action: "reconsider_capability_selection";
      selection: RoleCapabilitySelectionProjection;
      cause: RoleCapabilitySelectionReconsiderationCause;
      acknowledgement?: undefined;
      title?: undefined;
    }>;

export type RootContractDecision = RootContractAction &
  Readonly<{ workPlan?: ModelWorkPlanUpdate }>;

export type RootContractDecisionOutcome = Readonly<{
  interaction?: UserInteractionProposal;
  /** Bound by the contract to the current accepted invocation, never restored from history. */
  nestedOperationAdmission?: RootNestedOperationAdmission;
  decision: RootContractDecision;
  steeringVersion: number;
  /** Ephemeral authoring bound to this accepted decision and steering version. */
  memoryCandidates?: readonly MemoryCandidate[];
}>;

export type RootNestedOperationAdmission = Readonly<{
  capabilityId: string;
  admittedOperationIds: readonly string[];
}>;

export type RootContractAdapter<TRequest> = Readonly<{
  contractId: string;
  /** Presentation support only; does not grant execution or completion authority. */
  supportedInteractionKinds?: readonly UserInteractionKind[];
  decisionModelStep: ModelStep;
  responseModelStep: ModelStep;
  /** Preserve legacy Supervisor timing unless a contract opts into sealed presentation. */
  deferRespondPresentation?: boolean;
  projectCallIdentity(head: RoleCallLedgerHead): RootContractCallIdentity;
  projectResume(
    ledger: RoleCallLedger,
    commit: RoleCallChildReturnCommit,
  ): RoleChildReturnContext;
  decide(
    request: TRequest,
    options: Readonly<{
      head: RoleCallLedgerHead;
      callFrame: RoleCallFrame;
      call: RootContractCallIdentity;
      toolResults: RequestToolResultsView;
      includeAcknowledgement: boolean;
      includeTitle: boolean;
      allowedRoleIds: readonly RuntimeDelegateRoleId[];
      availableWorkerCapabilityCatalog: readonly WorkerCapabilityCatalogGroup[];
      availableSkillWriteOperationIds?: readonly string[];
      memoryRecallMessage?: ChatMessage;
      resume?: RoleChildReturnContext;
    }>,
  ): Promise<RootContractDecisionOutcome>;
  authorResponse(
    request: TRequest,
    options: Readonly<{
      head: RoleCallLedgerHead;
      callFrame: RoleCallFrame;
      steeringVersion: number;
      responseRecommendation?: string;
      responseRecommendationOrigin?: "skill_authoring_no_save";
      directResponse?: RootAuthoredResponse;
      memoryCandidates?: readonly MemoryCandidate[];
      call: RootContractCallIdentity;
      toolResults: RequestToolResultsView;
      resume?: RoleChildReturnContext;
      memoryRecallMessage?: ChatMessage;
    }>,
  ): Promise<RootAuthoredResponse>;
}>;

export type CompiledExecutionPolicy<TRequest> = Readonly<{
  authority: ExecutionPolicyAuthoritySnapshot;
  rootContract: RootContractAdapter<TRequest>;
  roleExecutors: RoleExecutorRegistry<TRequest, RequestRoleExecutionHandoff>;
}>;
