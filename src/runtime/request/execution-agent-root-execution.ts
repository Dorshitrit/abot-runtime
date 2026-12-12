import {
  projectSupervisorCallIdentity,
  projectSupervisorResumeContext,
} from "../steps/supervisor-decision/index.js";
import {
  EXECUTION_AGENT_DECISION_MODEL_STEP,
  EXECUTION_AGENT_RESPONSE_MODEL_STEP,
  runExecutionAgentDecision,
  runExecutionAgentAuthoredResponse,
} from "../steps/execution-agent/index.js";
import { encodeExecutionAgentAuditObjective } from "../steps/auditor-decision/index.js";
import { bindExecutionAgentPlanUpdate } from "./execution-agent-plan-update.js";
import { resumeFilePayloadAuthoring } from "./execution-file-payload/resume.js";
import {
  projectRequestSteeringSnapshot,
  resolveRequestSteeringInbox,
} from "./request-steering.js";
import type {
  RequestRootContractAdapter,
  RootContractDecision,
} from "./root-execution-kernel.js";

export const EXECUTION_AGENT_ROOT_CONTRACT: RequestRootContractAdapter =
  Object.freeze({
    contractId: "execution_agent",
    supportedInteractionKinds: Object.freeze(["message"] as const),
    decisionModelStep: EXECUTION_AGENT_DECISION_MODEL_STEP,
    responseModelStep: EXECUTION_AGENT_RESPONSE_MODEL_STEP,
    deferRespondPresentation: true,
    projectCallIdentity: projectSupervisorCallIdentity,
    projectResume: projectSupervisorResumeContext,
    async decide(request, options) {
      const requestSteering = resolveRequestSteeringInbox(
        request.requestSteering,
      );
      const continuation = await resumeFilePayloadAuthoring(request, {
        head: options.head, call: options.callFrame, steeringSnapshot: requestSteering.snapshot(),
      });
      const outcome = continuation ?? await runExecutionAgentDecision(request, {
        head: options.head,
        call: options.callFrame,
        steeringSnapshot: requestSteering.snapshot(),
        includeAcknowledgement: false,
        includeTitle: options.includeTitle,
        allowPlanner: options.allowedRoleIds.includes("planner"),
        allowAuditor: options.allowedRoleIds.includes("reviewer"),
        ...(options.memoryRecallMessage
          ? { memoryRecallMessage: options.memoryRecallMessage }
          : {}),
      });
      return Object.freeze({
        decision: {
          ...projectKernelDecision(outcome.decision, outcome.steeringVersion),
          ...("workPlan" in outcome.decision && outcome.decision.workPlan
            ? {
                workPlan: bindExecutionAgentPlanUpdate(
                  options.head,
                  options.callFrame,
                  outcome.decision.workPlan,
                ),
              }
            : {}),
        },
        ...("interaction" in outcome.decision && outcome.decision.interaction
          ? { interaction: outcome.decision.interaction }
          : {}),
        ...(outcome.nestedOperationAdmission ? { nestedOperationAdmission: outcome.nestedOperationAdmission } : {}),
        steeringVersion: outcome.steeringVersion,
      });
    },
    async authorResponse(request, options) {
      if (options.directResponse !== undefined)
        return options.directResponse;
      const requestSteering = resolveRequestSteeringInbox(
        request.requestSteering,
      );
      return runExecutionAgentAuthoredResponse(request, {
        head: options.head,
        call: options.callFrame,
        steeringSnapshot: projectRequestSteeringSnapshot(
          requestSteering,
          options.steeringVersion,
        ),
        ...(options.memoryRecallMessage
          ? { memoryRecallMessage: options.memoryRecallMessage }
          : {}),
      });
    },
  });

function projectKernelDecision(
  decision: Awaited<ReturnType<typeof runExecutionAgentDecision>>["decision"],
  steeringVersion: number,
): RootContractDecision {
  const presentation = {
    ...(decision.title !== undefined ? { title: decision.title } : {}),
  };
  switch (decision.action) {
    case "recall_memory":
      return Object.freeze({
        action: "recall_memory",
        query: decision.query,
        ...presentation,
      });
    case "reconsider_capability_selection":
      return Object.freeze({
        action: "reconsider_capability_selection" as const,
        selection: decision.selection,
        cause: decision.cause,
      });
    case "discover_capabilities":
      return { action: "update_capability_scope", mode: "discover", discovery: decision.discovery,
        catalogGroupIds: decision.catalogGroupIds, ...presentation };
    case "invoke_capability":
      if (!decision.controls) {
        throw new Error("execution_agent_capability_controls_missing");
      }
      return Object.freeze({
        action: "invoke_capability" as const,
        ...(decision.keepToolIds ? { keepToolIds: decision.keepToolIds } : {}),
        capabilityId: decision.capabilityId,
        ...(decision.authoringObjective ? { authoringObjective: decision.authoringObjective } : {}),
        controls: decision.controls,
        ...(decision.workingDirectory !== undefined
          ? { workingDirectory: decision.workingDirectory }
          : {}),
        ...presentation,
      });
    case "invoke_capabilities":
      if (decision.invocations.some((invocation) => !invocation.controls)) {
        throw new Error("execution_agent_capability_controls_missing");
      }
      return Object.freeze({
        action: "invoke_capabilities" as const,
        ...(decision.keepToolIds ? { keepToolIds: decision.keepToolIds } : {}),
        invocations: Object.freeze(
          decision.invocations.map((invocation) =>
            Object.freeze({
              capabilityId: invocation.capabilityId,
              ...(invocation.authoringObjective ? { authoringObjective: invocation.authoringObjective } : {}),
              controls: invocation.controls!,
            }),
          ),
        ),
        ...(decision.workingDirectory !== undefined
          ? { workingDirectory: decision.workingDirectory }
          : {}),
        ...presentation,
      });
    case "respond":
      return Object.freeze({
        action: "respond" as const, ...presentation,
        ...(decision.response !== undefined ? {
          directResponse: Object.freeze({
            finalResponse: decision.response,
            memoryCandidates: decision.memoryCandidates ?? Object.freeze([]),
          }),
        } : {}),
      });
    case "blocked":
      return Object.freeze({
        action: "blocked" as const,
        response: decision.response,
        ...presentation,
      });
    case "invoke_planner":
      return Object.freeze({
        action: "invoke_role" as const,
        roleId: "planner" as const,
        objective: decision.objective,
        ...presentation,
      });
    case "invoke_auditor":
      return Object.freeze({
        action: "invoke_role" as const,
        roleId: "reviewer" as const,
        objective: encodeExecutionAgentAuditObjective(
          decision.criterionIds,
          steeringVersion,
        ),
        ...presentation,
      });
  }
}
