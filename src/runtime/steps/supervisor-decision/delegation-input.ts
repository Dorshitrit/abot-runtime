import { projectCapabilityBrief, projectCapabilityBriefAtHeadroom } from "../../context/capability-brief.js";
import { resolveCapabilityBriefHeadroom } from "../../context/capability-brief-budget.js";
import type { RequestContextPinnedPart } from "../../context/request-context-contracts.js";
import { estimateMessageTokens } from "../../context/token-estimator.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import { buildCoreSkillReadContextMessages } from "../../context/core-skill-read-context.js";
import { resolveMemoryRecallSteeringVersion } from "../../long-term-memory/recall-binding.js";
import { buildSupervisorMemoryRecallContinuationParts } from "./memory-recall-continuation.js";
import { buildSparkConversationInstructions } from "../../context/spark-conversation-policy.js";
import { projectLatestSettledConversationTurn, projectRequestContext } from "../../context/request-context.js";
import { projectSupervisorExecutedTurnHistory } from "../../context/supervisor-executed-turn-history.js";
import { buildRequestTemporalContextMessage } from "../../context/request-temporal-context.js";
import { chatAttachmentReferences } from "../../context/chat-attachment-reference.js";
import { projectScheduledExecutionContext } from "../../context/scheduled-execution-context.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import { traceDebug } from "../../observability/debug-logger.js";
import { SUPERVISOR_DECISION_MODEL_STEP, supervisorPlanCapacity } from "./contracts.js";
import { createSupervisorDelegationFormat, selectInitialDelegationRoles } from "./delegation-contract.js";
import { buildSupervisorDelegationInstructions } from "./delegation-prompt.js";
import { projectSupervisorArtifactPaths } from "./artifact-paths.js";
import type { buildSupervisorDecisionInput, SupervisorDecisionInputRequest } from "./input.js";
import { SUPER_SKILL_DELEGATION_INSTRUCTION, SUPER_SKILL_GUIDANCE_INSTRUCTION } from "../supervisor-skill-instructions.js";

/**
 * Initial delegation uses one exact settled conversation turn and captured Skill
 * guidance and passive group discovery, without the full routing history. Guidance
 * remains passive and is not copied into objectives or session checkpoints.
 */
export function buildSupervisorDelegationInput(
  request: SupervisorDecisionInputRequest,
  options: Parameters<typeof buildSupervisorDecisionInput>[1] & {
    fusedRouting?: boolean; gateRequiresProcedure?: boolean; routingGuidance?: ChatMessage;
  },
): ReturnType<typeof buildSupervisorDecisionInput> {
  const { remainingRoleCalls } = options;
  const allowedRoleIds = selectInitialDelegationRoles(options.allowedRoleIds);
  const canCreatePlan = supervisorPlanCapacity(allowedRoleIds, remainingRoleCalls) > 0;
  const availableWorkerCapabilityCatalog = allowedRoleIds.includes("worker")
    ? (options.availableWorkerCapabilityCatalog ?? []) : [];
  const allowMemoryRecall = options.allowMemoryRecall === true && options.memoryRecallMessage === undefined;
  const continuationParts: RequestContextPinnedPart[] = [];
  if (options.memoryRecallMessage) {
    const diagnostic = options.diagnostic;
    if (!diagnostic?.callId || !diagnostic.invocationAttempt)
      throw new Error("supervisor_recall_call_identity_required");
    resolveMemoryRecallSteeringVersion(options.memoryRecallMessage, request.requestId, diagnostic.callId);
    continuationParts.push(...buildSupervisorMemoryRecallContinuationParts({
      memoryRecallMessage: options.memoryRecallMessage,
      currentCallId: diagnostic.callId,
      currentInvocationAttempt: diagnostic.invocationAttempt,
    }));
  }
  const format = createSupervisorDelegationFormat({ allowedRoleIds, remainingRoleCalls, allowMemoryRecall, availableWorkerCapabilityCatalog });
  const skillMessages = buildCoreSkillReadContextMessages(options.skillReadHead, "delegate");
  const hasSkillReadContext = skillMessages.length > 0;
  const budget = resolveModelContextBudget({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    modelPreference: request.modelPreference,
    modelPolicy: request.modelPolicy,
  });
  const instructions = [
    buildSupervisorDelegationInstructions({
      hasWorkerCapabilityCatalog: availableWorkerCapabilityCatalog.length > 0,
      allowedRoleIds, remainingRoleCalls, allowMemoryRecall, hasMemoryRecallContext: options.memoryRecallMessage !== undefined,
      fusedRouting: options.fusedRouting,
      gateRequiresProcedure: options.gateRequiresProcedure,
    }),
    ...(hasSkillReadContext ? [SUPER_SKILL_GUIDANCE_INSTRUCTION, SUPER_SKILL_DELEGATION_INSTRUCTION] : []),
    ...buildSparkConversationInstructions(request.sessionKind),
  ].join("\n");
  const scheduledExecution = projectScheduledExecutionContext(request, instructions, "decision");
  const referenceMessages: ChatMessage[] = [
    ...scheduledExecution.referenceMessages,
    ...chatAttachmentReferences(request.attachmentContext, "decision"),
    ...skillMessages,
    ...(!options.memoryRecallMessage && options.initialMemoryMessage ? [options.initialMemoryMessage] : []),
    ...(request.temporalContext ? [buildRequestTemporalContextMessage(request.temporalContext)] : []),
  ];
  const historyMessages = projectSupervisorExecutedTurnHistory(projectLatestSettledConversationTurn(request.historyMessages) ?? [], request.sessionMemory);
  const contextInput: Parameters<typeof projectRequestContext>[0] = {
    instructions: scheduledExecution.instructions,
    format,
    prompt: request.prompt,
    historyMessages,
    // The fused entry and routing phases share one overflow summary.
    historyRetention: "compaction_managed",
    referenceMessages,
    continuationParts,
    ...(request.attachments ? { attachments: request.attachments } : {}),
    budget,
    diagnostic: options.diagnostic,
    onEvent: request.onEvent,
    deferCompactionFailure: true,
  };
  const catalog = {
    groups: availableWorkerCapabilityCatalog,
    entries: options.capabilityBriefEntries,
    retainBindings: canCreatePlan,
  };
  const capabilityBrief = projectCapabilityBrief({
    ...catalog, context: contextInput, additionalBudgetMessages: options.capabilityBriefBudgetMessages,
  });
  const minimumDelegationBrief = catalog.retainBindings && capabilityBrief.level === "descriptions"
    ? projectCapabilityBriefAtHeadroom({
        ...catalog, includeDescriptions: false, headroom: 0, tokenEstimation: budget.tokenEstimation,
      }).message
    : catalog.retainBindings ? capabilityBrief.message : undefined;
  if (capabilityBrief.message) referenceMessages.push(capabilityBrief.message);
  const artifactPathsProjection = projectSupervisorArtifactPaths({
    targets: request.sessionArtifactPaths,
    context: contextInput,
    additionalBudgetMessages: options.capabilityBriefBudgetMessages,
  });
  if (artifactPathsProjection) referenceMessages.push(artifactPathsProjection.message);
  const finalInput = { ...contextInput, instructions: artifactPathsProjection?.instructions ?? contextInput.instructions };
  const guidance = options.routingGuidance;
  if (guidance && estimateMessageTokens(guidance, budget.tokenEstimation) <= resolveCapabilityBriefHeadroom({
    context: finalInput, additionalBudgetMessages: options.capabilityBriefBudgetMessages,
  })) {
    // Keep the recall call and its receipt together. Guidance is never part of the tool result.
    if (continuationParts.length) continuationParts.push({
      sourceRef: "supervisor-routing-guidance", category: "role_continuation", retention: "exact", messages: [guidance],
    });
    else referenceMessages.push(guidance);
  }
  const projected = projectRequestContext(finalInput);
  const selectedIds = new Set(projected.selectedHistoryMessageIds);
  const context = {
    ...projected,
    omittedHistoryMessageIds: request.historyMessages
      .filter((message) => !selectedIds.has(message.id)).map((message) => message.id),
  };
  traceDebug("runtime.supervisor", "delegation.context.projected", {
    ...options.diagnostic,
    messageCount: context.messages.length,
    messageCharacterCount: context.messages.reduce((sum, message) => sum + message.content.length, 0),
    selectedHistoryMessageCount: context.selectedHistoryMessageIds.length,
    omittedHistoryMessageCount: context.omittedHistoryMessageIds.length,
    referenceMessageCount: referenceMessages.length,
    allowedRoleIds,
    canCreatePlan,
  });
  return {
    context, format, modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    delegationOnly: true,
    minimumDelegationBrief,
    includeAcknowledgement: false, includeTitle: false, includeResponseRecommendation: false,
    allowMemoryRecall, allowSkillAuthoring: false, allowedRoleIds, remainingRoleCalls,
    availableWorkerCapabilityCatalog,
    ...(artifactPathsProjection ? { artifactPathsProjection } : {}),
  };
}
