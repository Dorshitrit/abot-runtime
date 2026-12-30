import type { SupervisorToolEvidence } from "../../context/supervisor-tool-evidence.js";
import { projectSupervisorSkillReadContext } from "../../context/core-skill-read-context.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import { buildSparkConversationInstructions } from "../../context/spark-conversation-policy.js";
import type {
  ChatMessage,
  ModelGatewayJsonSchemaFormat,
} from "../../../model-gateway/types.js";
import type { ToolAvailabilityEntry } from "../../../capabilities/tool-types.js";
import { projectCapabilityBrief } from "../../context/capability-brief.js";
import { resolveConfiguredStepInstructionMetadata } from "../../config/runner/step-instructions.js";
import type { RequestContextProjection } from "../../context/request-context-contracts.js";
import { projectRequestContext } from "../../context/request-context.js";
import { projectSupervisorDecisionSessionMemory } from "../../context/supervisor-executed-turn-history.js";
import { buildRequestTemporalContextMessage } from "../../context/request-temporal-context.js";
import { chatAttachmentReferences } from "../../context/chat-attachment-reference.js";
import { projectScheduledExecutionContext } from "../../context/scheduled-execution-context.js";
import {
  buildRequestToolResultsMessage,
  type RequestToolResultsView,
} from "../../context/request-tool-results.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import type { WorkerCapabilityCatalogGroup } from "../../orchestration/worker-capabilities/index.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import {
  SUPERVISOR_DECISION_MODEL_STEP,
  selectSupervisorDecisionRoles,
  supervisorPlanCapacity,
  type SupervisorDecisionDiagnosticContext,
  type SupervisorDelegateRoleId,
  type SupervisorResumeContext,
} from "./contracts.js";
import {
  traceSupervisorChildResultProjected,
  traceSupervisorContextProjected,
} from "./diagnostics.js";
import { createSupervisorDecisionFormat } from "./format.js";
import {
  projectSupervisorArtifactPaths,
  type SupervisorArtifactPathsProjection,
} from "./artifact-paths.js";
import {
  buildSupervisorDecisionInstructions,
  buildSupervisorMemoryAvailabilityInstructions,
} from "./prompt.js";
import {
  buildSupervisorContinuationPart,
  hasSupervisorWorkerSteeringHandoff,
  projectSupervisorRetiredPlanMessages,
  projectCompletedSupervisorChildHistory,
} from "./resume.js";
import { projectSupervisorPlanProgress } from "./plan-progress.js";
import { projectSupervisorToolChange, TOOL_CHANGE_GUIDANCE } from "./tool-change.js";
import { buildSupervisorMemoryRecallContinuationParts } from "./memory-recall-continuation.js";
import { canRecommendDirectSupervisorResponse } from "./response-recommendation.js";

export type SupervisorDecisionInputRequest = Pick<
  RequestExecutionSeed,
  | "requestId"
  | "prompt"
  | "historyMessages"
  | "sessionKind"
  | "runnerConfig"
  | "attachments"
  | "attachmentContext"
  | "agentMode"
  | "modelPreference"
  | "modelPolicy"
> &
  Partial<
    Pick<
      RequestExecutionSeed,
      | "shouldGenerateSessionTitle"
      | "onEvent"
      | "temporalContext"
      | "scheduledExecution"
      | "sessionMemory"
      | "sessionArtifactPaths"
      | "longTermMemory"
    >
  >;

export function buildSupervisorDecisionInput(
  request: SupervisorDecisionInputRequest,
  options: Readonly<{
    toolResults: RequestToolResultsView;
    supervisorToolEvidence?: SupervisorToolEvidence;
    skillReadHead?: RoleCallLedgerHead;
    includeAcknowledgement?: boolean;
    includeTitle?: boolean;
    allowMemoryRecall?: boolean;
    allowSkillAuthoring?: boolean;
    memoryRecallMessage?: ChatMessage;
    initialMemoryMessage?: ChatMessage;
    remainingRoleCalls?: number;
    allowedRoleIds?: readonly SupervisorDelegateRoleId[];
    diagnostic?: SupervisorDecisionDiagnosticContext;
    resume?: SupervisorResumeContext;
    availableWorkerCapabilityCatalog?: readonly WorkerCapabilityCatalogGroup[];
    capabilityBriefEntries?: readonly ToolAvailabilityEntry[];
    capabilityBriefBudgetMessages?: readonly ChatMessage[];
  }>,
): {
  context: RequestContextProjection;
  format: ModelGatewayJsonSchemaFormat;
  modelStep: typeof SUPERVISOR_DECISION_MODEL_STEP;
  includeAcknowledgement: boolean;
  includeTitle: boolean;
  includeResponseRecommendation: boolean;
  delegationOnly?: boolean;
  minimumDelegationBrief?: ChatMessage;
  allowMemoryRecall: boolean;
  allowSkillAuthoring: boolean;
  remainingRoleCalls?: number;
  allowedRoleIds: readonly SupervisorDelegateRoleId[];
  availableWorkerCapabilityCatalog: readonly WorkerCapabilityCatalogGroup[];
  artifactPathsProjection?: SupervisorArtifactPathsProjection;
} {
  if (options.resume && options.includeTitle === true) {
    throw new Error("supervisor_resume_title_not_allowed");
  }
  if (options.resume && options.includeAcknowledgement === true) {
    throw new Error("supervisor_resume_acknowledgement_not_allowed");
  }
  const includeAcknowledgement = options.resume
    ? false
    : options.includeAcknowledgement === true;
  const includeTitle = options.resume
    ? false
    : (options.includeTitle ?? request.shouldGenerateSessionTitle ?? false);
  const includeResponseRecommendation =
    canRecommendDirectSupervisorResponse(options);
  const { remainingRoleCalls } = options;
  const allowedRoleIds = selectSupervisorDecisionRoles(options.allowedRoleIds);
  const availableWorkerCapabilityCatalog = allowedRoleIds.includes("worker")
    ? (options.availableWorkerCapabilityCatalog ??
      EMPTY_WORKER_CAPABILITY_CATALOG)
    : EMPTY_WORKER_CAPABILITY_CATALOG;
  const format = createSupervisorDecisionFormat({
    allowMemoryRecall: options.allowMemoryRecall === true,
    allowSkillAuthoring: options.allowSkillAuthoring === true,
    includeAcknowledgement,
    includeTitle,
    includeResponseRecommendation,
    remainingRoleCalls,
    allowedRoleIds,
    availableWorkerCapabilityCatalog,
  });
  const diagnostic =
    options.diagnostic ??
    ({
      requestId: request.requestId,
      modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    } satisfies SupervisorDecisionDiagnosticContext);
  const history = options.resume ?? projectCompletedSupervisorChildHistory(options.skillReadHead);
  const progress = projectSupervisorPlanProgress(options.skillReadHead, history);
  const toolChange = projectSupervisorToolChange(request.requestId, options.skillReadHead, history);
  const continuation = history
    ? {
        resume: history,
        plannedChildren: progress?.plannedChildren,
        currentCallId: requireSupervisorCallId(diagnostic),
        currentInvocationAttempt:
          requireSupervisorInvocationAttempt(diagnostic),
      }
    : undefined;
  const roleContinuationPart = continuation
    ? buildSupervisorContinuationPart(continuation) : undefined;
  const roleContinuationParts = roleContinuationPart ? [roleContinuationPart] : [];
  const initialMemoryMessage = options.memoryRecallMessage
    ? undefined
    : options.initialMemoryMessage;
  const skillReadContext = projectSupervisorSkillReadContext(options.skillReadHead);
  const hasWorkerSteeringHandoff = options.resume !== undefined && continuation !== undefined &&
    hasSupervisorWorkerSteeringHandoff(continuation);
  const referenceMessages = [
    ...(progress ? [progress.message] : []),
    ...(toolChange ? [toolChange] : []),
    ...projectSupervisorRetiredPlanMessages(options.skillReadHead, hasWorkerSteeringHandoff ? options.resume : undefined),
    ...skillReadContext.referenceMessages,
    ...chatAttachmentReferences(request.attachmentContext, "decision"),
    ...(initialMemoryMessage ? [initialMemoryMessage] : []),
    ...(request.temporalContext
      ? [buildRequestTemporalContextMessage(request.temporalContext)]
      : []),
    ...(options.supervisorToolEvidence?.buildMessages() ??
      (options.toolResults.results.length > 0
        ? [buildRequestToolResultsMessage(options.toolResults)]
        : [])),
  ];
  const budget = resolveModelContextBudget({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    ...(request.modelPreference
      ? { modelPreference: request.modelPreference }
      : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
  });
  const configuredInstructionMetadata =
    resolveConfiguredStepInstructionMetadata({
      runnerConfig: request.runnerConfig,
      modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    });
  const instructions = [
    buildSupervisorDecisionInstructions({
      allowMemoryRecall: options.allowMemoryRecall === true,
      allowSkillAuthoring: options.allowSkillAuthoring === true,
      hasMemoryRecallContext: options.memoryRecallMessage !== undefined,
      hasInitialMemoryContext: initialMemoryMessage !== undefined,
      includeAcknowledgement,
      includeTitle,
      includeResponseRecommendation,
      allowedRoleIds,
      hasCompletedChildResult: history !== undefined,
      remainingRoleCalls,
      hasWorkerSteeringHandoff,
      hasRequestToolResults: options.toolResults.results.length > 0,
      availableWorkerCapabilityCatalog,
    }),
    ...(toolChange ? [TOOL_CHANGE_GUIDANCE] : []),
    ...buildSupervisorMemoryAvailabilityInstructions(request.longTermMemory),
    ...buildSparkConversationInstructions(request.sessionKind),
  ].join("\n");
  const scheduledExecution = projectScheduledExecutionContext(
    request,
    instructions,
    "decision",
  );
  referenceMessages.unshift(...scheduledExecution.referenceMessages);
  const sessionMemory = projectSupervisorDecisionSessionMemory(request);
  const contextInput: Parameters<typeof projectRequestContext>[0] = {
    instructions: scheduledExecution.instructions,
    format,
    ...sessionMemory,
    prompt: request.prompt,
    ...(request.attachments ? { attachments: request.attachments } : {}),
    ...(referenceMessages.length > 0 ? { referenceMessages } : {}),
    continuationParts: [
      ...(options.memoryRecallMessage
        ? buildSupervisorMemoryRecallContinuationParts({
            memoryRecallMessage: options.memoryRecallMessage,
            plannedChildren: progress?.plannedChildren,
            ...(history ? { resume: history } : {}),
            currentCallId: requireSupervisorCallId(diagnostic),
            currentInvocationAttempt: requireSupervisorInvocationAttempt(diagnostic),
          })
        : roleContinuationParts),
      ...skillReadContext.continuationParts,
    ],
    budget,
    diagnostic,
    ...(request.onEvent ? { onEvent: request.onEvent } : {}),
    deferCompactionFailure: true,
  };
  const capabilityBrief = projectCapabilityBrief({
    groups: availableWorkerCapabilityCatalog,
    retainBindings: supervisorPlanCapacity(allowedRoleIds, remainingRoleCalls) > 0,
    context: contextInput,
    ...(options.capabilityBriefEntries === undefined
      ? {}
      : { entries: options.capabilityBriefEntries }),
    ...(options.capabilityBriefBudgetMessages === undefined
      ? {}
      : { additionalBudgetMessages: options.capabilityBriefBudgetMessages }),
  });
  if (capabilityBrief.message) referenceMessages.push(capabilityBrief.message);
  const artifactPaths = projectSupervisorArtifactPaths({
    targets: request.sessionArtifactPaths,
    context: { ...contextInput, referenceMessages },
    additionalBudgetMessages: options.capabilityBriefBudgetMessages,
  });
  if (artifactPaths) referenceMessages.push(artifactPaths.message);
  const context = projectRequestContext({
    ...contextInput,
    instructions: artifactPaths?.instructions ?? contextInput.instructions,
    ...(referenceMessages.length > 0 ? { referenceMessages } : {}),
  });

  traceSupervisorContextProjected({
    diagnostic,
    allowMemoryRecall: options.allowMemoryRecall === true,
    allowSkillAuthoring: options.allowSkillAuthoring === true,
    context,
    format,
    historyMessageCount: sessionMemory.historyMessages.length,
    attachmentCount: request.attachments?.length ?? 0,
    referenceMessageCount: referenceMessages.length,
    continuationMessageCount: contextInput.continuationParts?.reduce(
      (count, part) => count + part.messages.length,
      0,
    ) ?? 0,
    completedChildResultCount: history?.completedChildren.length ?? 0,
    completedChildSummaryLength:
      history?.completedChildren.reduce(
        (total, child) => total + child.summary.length,
        0,
      ) ?? 0,
    allowedRoleIds,
    remainingRoleCalls,
    availableWorkerCapabilityCatalog,
    capabilityBrief,
    configuredInstructionBlockCount: configuredInstructionMetadata.blockCount,
    configuredInstructionCharacterCount:
      configuredInstructionMetadata.characterCount,
    configuredInstructionRefs: configuredInstructionMetadata.refs,
    configuredInstructionContentHashes:
      configuredInstructionMetadata.contentHashes,
  });
  if (options.resume) {
    traceSupervisorChildResultProjected({
      diagnostic,
      resume: options.resume,
      continuationMessageCount: roleContinuationPart?.messages.length ?? 0,
    });
  }

  return {
    context,
    format,
    modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    includeAcknowledgement,
    includeTitle,
    includeResponseRecommendation,
    allowMemoryRecall: options.allowMemoryRecall === true,
    allowSkillAuthoring: options.allowSkillAuthoring === true,
    remainingRoleCalls,
    allowedRoleIds,
    availableWorkerCapabilityCatalog,
    ...(artifactPaths ? { artifactPathsProjection: artifactPaths } : {}),
  };
}

const EMPTY_WORKER_CAPABILITY_CATALOG: readonly WorkerCapabilityCatalogGroup[] =
  Object.freeze([]);

function requireSupervisorCallId(
  diagnostic: SupervisorDecisionDiagnosticContext,
): string {
  if (!diagnostic.callId) {
    throw new Error("supervisor_resume_call_identity_required");
  }
  return diagnostic.callId;
}

function requireSupervisorInvocationAttempt(
  diagnostic: SupervisorDecisionDiagnosticContext,
): number {
  if (
    typeof diagnostic.invocationAttempt !== "number" ||
    !Number.isSafeInteger(diagnostic.invocationAttempt) ||
    diagnostic.invocationAttempt < 1
  ) {
    throw new Error("supervisor_resume_invocation_attempt_required");
  }
  return diagnostic.invocationAttempt;
}
