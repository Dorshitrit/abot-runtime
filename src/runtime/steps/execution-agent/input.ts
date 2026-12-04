import { shouldUseStableExecutionContextPrefix } from "../../../model-gateway/policy/context-prefix-policy.js";
import { findExecutionActivationBoundary, projectExecutionContextPrefix } from "./context-prefix.js";
import { projectExecutionChildContinuations } from "./child-continuation.js";
import { projectInformationBasketCandidates, type BasketCandidateProjection } from "../../information-basket/candidate-context.js";
import { projectAvailableSkillsInstructions } from "../../knowledge-skills/available-skills-projection.js";
import {
  buildRuntimeFilesystemScopeMessage,
  canEstablishRuntimeWorkingDirectory,
} from "../../context/runtime-filesystem-scope.js";
import { canAuthorDirectResponseMemory, resolveDirectResponseOffer } from "./direct-response-policy.js";
import { projectStableExecutionDecisionFormat } from "./stable-decision-format.js";
import { projectExecutionResultBudget, projectExecutionResultBudgetCharacters } from "./capability-result-budget.js";
import { buildExecutionDecisionContractMessage } from "./decision-contract-context.js";
import { buildExecutionInputInstructions } from "./input-instructions.js";
import { traceDebug } from "../../observability/debug-logger.js";
import type {
  ChatMessage,
  ModelGatewayJsonSchemaFormat,
} from "../../../model-gateway/types.js";
import type { RequestContextProjection } from "../../context/request-context-contracts.js";
import { projectRequestContext } from "../../context/request-context.js";
import { projectRootSessionMemory } from "../../context/session-memory/root-projection.js";
import { hasExecutionHistoryReference } from "../../context/session-memory/execution-reference-memory.js";
import { buildConversationMemoryAuthoringPlainTextMessage } from "../../long-term-memory/conversation-authoring/plain-text-context.js";
import type { ExecutionMemoryProjection } from "../../long-term-memory/initial-context.js";
import { canOfferMemoryRecall } from "../../long-term-memory/recall-policy.js";
import { projectMemoryRecallContinuations } from "../../long-term-memory/recall-continuation.js";
import { buildRequestTemporalContextMessage } from "../../context/request-temporal-context.js";
import { buildImmediateOperationSupervisionEvidenceMessage } from "../../context/operation-supervision-evidence.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import type {
  CapabilityCatalogGroup,
  CapabilityDescriptor,
} from "../../orchestration/capability-adapters/index.js";
import {
  resolveRequestWorkerCapabilities,
  type RequestExecutionScope,
} from "../../request/execution-scope.js";
import { resolveRequestCapabilityBriefEntries } from "../../request/capability-brief.js";
import { appendRequestSteeringContext } from "../../request/request-steering-context.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import {
  EXECUTION_AGENT_ROOT_AUDIT_CRITERION_ID,
  projectAuditorInputState,
} from "../auditor-decision/index.js";
import {
  EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX,
  EXECUTION_AGENT_DECISION_MODEL_STEP,
  type ExecutionAgentDecisionContractOptions,
} from "./contracts.js";
import {
  projectEligibleControlsEvidenceExecutionIds,
  requiresControlsEvidenceSelection,
} from "./controls-evidence-contract.js";
import {
  createExecutionAgentDecisionFormat,
  prepareExecutionAgentDecisionContract,
} from "./format.js";
import { projectExecutionWorkPlanOptions } from "./work-plan-sources.js";
import type { ExecutionAgentInstructionOptions } from "./prompt.js";
import {
  assertExecutionAgentCanonicalSource,
  resolveExecutionCapabilityScope,
  resolveExecutionSchemaCapabilities,
  type ExecutionCapabilityScope,
} from "./capability-scope.js";
import {
  type ExecutionObservationGuidance,
} from "./observation-guidance.js";
import {
  buildExecutionCapabilityCatalogMessage,
  buildExecutionCapabilityGroupCatalogMessage,
  buildExecutionContinuation,
  buildExecutionDecisionStateMessage,
} from "./state-context.js";

export type ExecutionAgentInput = Readonly<{
  context: RequestContextProjection;
  messages: ReturnType<typeof appendRequestSteeringContext>;
  format: ModelGatewayJsonSchemaFormat;
  contract: ExecutionAgentDecisionContractOptions;
  modelStep: typeof EXECUTION_AGENT_DECISION_MODEL_STEP;
  capabilityCatalogGroups: readonly CapabilityCatalogGroup[];
  capabilities: readonly CapabilityDescriptor[];
  eligibleSessionArtifactPaths: readonly string[];
  basketCandidates?: BasketCandidateProjection;
  promptCacheBoundaryBeforeMessage?: ChatMessage;
  stableDecisionWire?: boolean;
}>;

type BuildExecutionAgentInputOptions = Readonly<{
  head: RoleCallLedgerHead;
  call: RoleCallFrame;
  steeringSnapshot: RequestSteeringSnapshot;
  includeAcknowledgement: boolean;
  includeTitle: boolean;
  allowPlanner: boolean;
  allowAuditor: boolean;
  memoryRecallMessage?: ChatMessage;
  memoryContext?: ExecutionMemoryProjection;
  capabilityScope?: ExecutionCapabilityScope;
  observationGuidance?: readonly ExecutionObservationGuidance[];
}>;

export function buildExecutionAgentInput(
  request: RequestExecutionScope,
  options: BuildExecutionAgentInputOptions,
): ExecutionAgentInput {
  assertExecutionAgentCanonicalSource(request, options.head, options.call);
  const useStablePrefix = shouldUseStableExecutionContextPrefix({
    agentMode: request.agentMode,
    modelStep: EXECUTION_AGENT_DECISION_MODEL_STEP,
    modelPreference: request.modelPreference,
    modelPolicy: request.modelPolicy,
  });
  const directResponse = resolveDirectResponseOffer(request, options.head, options.call);
  const {
    capabilities,
    capabilityCatalogGroups,
    activeCapabilityCatalogGroupIds,
    knownGroupIds,
    remainingExecutions,
    capabilityScopeAction,
    loadableCapabilities,
    unfitCapabilityIds,
    workingSet,
  } = options.capabilityScope ?? resolveExecutionCapabilityScope(request, options);
  const eligibleSessionArtifactPaths = projectEligibleSessionArtifactPaths(
    request.sessionArtifactPaths,
    options.head,
    options.call,
  );
  const auditInput = projectAuditorInputState(
    options.head,
    options.call.callId,
    options.steeringSnapshot.version,
  );
  const availableAuditCriterionIds =
    options.allowAuditor && auditInput.available
      ? Object.freeze([EXECUTION_AGENT_ROOT_AUDIT_CRITERION_ID])
      : Object.freeze([]);
  const memoryRecallMessage = request.longTermMemory?.enabled
    ? options.memoryRecallMessage
    : undefined;
  const memoryContext = request.longTermMemory?.enabled ? options.memoryContext : undefined;
  const automaticMemoryMessage = memoryRecallMessage ? undefined : memoryContext?.memoryMessage;
  const workPlan = projectExecutionWorkPlanOptions(options.head, options.call);
  const directMemoryAuthoring = canAuthorDirectResponseMemory(directResponse.maxLength, memoryContext)
    ? { ...(memoryContext.authoringContext ? { context: memoryContext.authoringContext } : {}) }
    : undefined;
  const contract = Object.freeze({
    ...(directResponse.maxLength !== undefined
      ? { directResponseMaxLength: directResponse.maxLength } : {}),
    ...(directMemoryAuthoring ? { directResponseMemoryAuthoring: directMemoryAuthoring } : {}),
    ...(workPlan ? { workPlan } : {}),
    allowMemoryRecall: canOfferMemoryRecall({
      enabled: request.longTermMemory?.enabled === true,
      recallCount: options.head.state.memoryRecalls.length,
      maxRecallCallsPerRequest: request.memoryRecallLimit,
    }),
    capabilities,
    ...(loadableCapabilities.length > 0
      ? { loadableCapabilityIds: loadableCapabilities.map(({ capabilityId }) => capabilityId) } : {}),
    eligibleControlsEvidenceExecutionIds:
      projectEligibleControlsEvidenceExecutionIds(options.head, options.call),
    capabilityCatalogGroupIds: knownGroupIds,
    activeCapabilityCatalogGroupIds,
    maxBatchCapabilityExecutions: Math.min(
      EXECUTION_AGENT_CAPABILITY_BATCH_COUNT_MAX,
      Math.max(0, remainingExecutions),
    ),
    includeAcknowledgement: options.includeAcknowledgement,
    includeTitle: options.includeTitle,
    allowRespond: true,
    allowUserInteraction: request.userInteractions !== undefined,
    allowPlanner: options.allowPlanner,
    allowAuditor: availableAuditCriterionIds.length > 0,
    availableAuditCriterionIds,
    includeWorkingDirectory: options.call.workingDirectory === undefined,
  } satisfies ExecutionAgentDecisionContractOptions);
  const preparedContract = prepareExecutionAgentDecisionContract(contract);
  const hasControlsEvidenceSelection = preparedContract.capabilities.some(
    ({ partition }) => requiresControlsEvidenceSelection(partition),
  );
  const format = useStablePrefix
    ? projectStableExecutionDecisionFormat(contract, resolveExecutionSchemaCapabilities(request, options.call, workingSet))
    : createExecutionAgentDecisionFormat(contract);
  const filesystemMessage = buildRuntimeFilesystemScopeMessage({
    scope: request.workerCapabilities.filesystemScope,
    workingDirectory: options.call.workingDirectory,
    capabilities,
    canSelectWorkingDirectory: canEstablishRuntimeWorkingDirectory(
      options.call.workingDirectory,
      preparedContract.capabilities.length > 0,
    ),
  });
  const instructionOptions: ExecutionAgentInstructionOptions = {
      allowDirectResponse: directResponse.maxLength !== undefined,
      allowWorkPlan: workPlan !== undefined,
      allowMemoryRecall: contract.allowMemoryRecall,
      hasMemoryRecallContext: memoryRecallMessage !== undefined,
      hasCapabilities: capabilities.length > 0,
      ...(loadableCapabilities.length > 0 ? { hasLoadableCapabilities: true } : {}),
      hasControlsEvidenceSelection,
      hasExecutionHistoryReference: hasExecutionHistoryReference(request.sessionMemory),
      hasCapabilityCatalogGroups: capabilityCatalogGroups.length > 0,
      capabilityScopeAction,
      allowPlanner: options.allowPlanner,
      availableAuditCriterionCount: availableAuditCriterionIds.length,
      allowRespond: true,
      allowUserInteraction: contract.allowUserInteraction,
      includeAcknowledgement: options.includeAcknowledgement,
      includeTitle: options.includeTitle,
      includeWorkingDirectory: options.call.workingDirectory === undefined,
  };
  const budget = resolveModelContextBudget({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: EXECUTION_AGENT_DECISION_MODEL_STEP,
    ...(request.modelPreference
      ? { modelPreference: request.modelPreference }
      : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
  });
  const resultBudget = projectExecutionResultBudget(budget);
  const resultBudgetCharacters = projectExecutionResultBudgetCharacters(resultBudget);
  const instructionContext = buildExecutionInputInstructions({
    request, options: instructionOptions, capabilities,
    observationGuidance: options.observationGuidance ?? [],
    directResponseMaxLength: directResponse.maxLength,
    directMemoryAuthoring: directMemoryAuthoring !== undefined,
    remainingExecutions, stablePrefix: useStablePrefix, resultBudgetCharacters,
  });
  const operationSupervisionEvidenceMessage =
    buildImmediateOperationSupervisionEvidenceMessage(
      options.head,
      resolveLedgerCallFrame(options.head, options.call),
    );
  const childContinuations = projectExecutionChildContinuations(options.head, options.call);
  const interactionContext = request.userInteractions?.projectContext();
  const directMemoryMessage = directMemoryAuthoring?.context
    ? buildConversationMemoryAuthoringPlainTextMessage(directMemoryAuthoring.context) : undefined;
  const stateMessage = buildExecutionDecisionStateMessage(
    options.head,
    options.call,
    options.steeringSnapshot.version,
    hasControlsEvidenceSelection ? contract.eligibleControlsEvidenceExecutionIds : undefined,
    childContinuations.map(({ resultRef }) => resultRef),
  );
  const hasCatalogEntries = capabilities.length > 0 || loadableCapabilities.length > 0;
  const catalogMessages = [
    buildExecutionCapabilityGroupCatalogMessage(
      useStablePrefix ? [...knownGroupIds].sort() : knownGroupIds,
      resolveRequestCapabilityBriefEntries(
        resolveRequestWorkerCapabilities(request), capabilityCatalogGroups,
      ),
    ),
    ...(!useStablePrefix && hasCatalogEntries ? [buildExecutionCapabilityCatalogMessage(capabilities, loadableCapabilities)] : []),
  ];
  const activationMessages = [
    ...(useStablePrefix ? instructionContext.referenceMessages : []),
    ...(useStablePrefix && hasCatalogEntries ? [buildExecutionCapabilityCatalogMessage(capabilities, loadableCapabilities)] : []),
    ...(interactionContext ? [interactionContext] : []),
    ...(filesystemMessage ? [filesystemMessage] : []),
    ...(directMemoryMessage ? [directMemoryMessage] : []),
    stateMessage,
    ...(operationSupervisionEvidenceMessage ? [operationSupervisionEvidenceMessage] : []),
    ...(useStablePrefix ? [buildExecutionDecisionContractMessage({
      requestId: request.requestId, callId: options.call.callId,
      activationCount: options.call.activationCount, instructions: instructionOptions,
      contract, remainingExecutions, unfitCapabilityIds, resultBudgetCharacters,
    })] : []),
  ];
  const referenceMessages = useStablePrefix ? [
    ...catalogMessages,
    ...(automaticMemoryMessage ? [automaticMemoryMessage] : []),
    ...(request.temporalContext ? [buildRequestTemporalContextMessage(request.temporalContext)] : []),
    ...activationMessages,
  ] : [
    ...(interactionContext ? [interactionContext] : []),
    ...(filesystemMessage ? [filesystemMessage] : []),
    ...instructionContext.referenceMessages,
    ...(automaticMemoryMessage ? [automaticMemoryMessage] : []),
    ...(directMemoryMessage ? [directMemoryMessage] : []),
    ...(request.temporalContext ? [buildRequestTemporalContextMessage(request.temporalContext)] : []),
    stateMessage,
    ...(operationSupervisionEvidenceMessage ? [operationSupervisionEvidenceMessage] : []),
    ...catalogMessages,
  ];
  const { messages: continuationMessages, latestGroup } = buildExecutionContinuation(
    options.head,
    options.call,
    projectMemoryRecallContinuations(memoryRecallMessage),
    childContinuations,
    resultBudget,
  );
  traceDebug("runtime.execution-agent", "continuation.projected", {
    requestId: request.requestId, callId: options.call.callId,
    invocationAttempt: options.call.activationCount,
    nativeChildResultCount: childContinuations.length,
    nativeChildResultRefs: childContinuations.map(({ resultRef }) => resultRef),
  });
  const sessionMemory = projectRootSessionMemory(request);
  traceDebug("runtime.execution-agent", "direct_response.offer", {
    requestId: request.requestId, reason: directResponse.reason,
    maxLength: directResponse.maxLength ?? null,
  });
  const contextInput: Parameters<typeof projectRequestContext>[0] = {
    instructions: instructionContext.instructions,
    format,
    ...sessionMemory,
    prompt: request.prompt,
    ...(request.attachments ? { attachments: request.attachments } : {}),
    referenceMessages,
    ...(continuationMessages.length > 0 ? { continuationMessages } : {}),
    deferCompactionFailure: true,
    budget,
    diagnostic: {
      requestId: request.requestId,
      modelStep: EXECUTION_AGENT_DECISION_MODEL_STEP,
      callId: options.call.callId,
    },
    onEvent: request.onEvent,
  };
  const skills = remainingExecutions > 0
    ? resolveRequestWorkerCapabilities(request).provider.getAvailableSkills?.() ?? []
    : [];
  const skillsProjection = projectAvailableSkillsInstructions({
    skills, context: useStablePrefix ? { ...contextInput, instructions: "" } : contextInput,
  });
  if (useStablePrefix && skillsProjection.trim()) {
    const skillsMessage: ChatMessage = { role: "system", content: skillsProjection };
    referenceMessages.push(skillsMessage);
    activationMessages.push(skillsMessage);
  }
  const instructionsWithSkills = useStablePrefix ? contextInput.instructions : skillsProjection;
  const basketCandidates = remainingExecutions > 0 ? projectInformationBasketCandidates({
    snapshot: request.workerCapabilities.provider.getInformationBasketCandidates?.(options.steeringSnapshot.version),
    context: { ...contextInput, instructions: instructionsWithSkills },
    additionalBudgetMessages: appendRequestSteeringContext([], options.steeringSnapshot),
  }) : undefined;
  if (basketCandidates) {
    referenceMessages.push(basketCandidates.message);
    activationMessages.push(basketCandidates.message);
  }
  const projectedContext = projectRequestContext({
    ...contextInput,
    instructions: instructionsWithSkills,
  });
  const context = useStablePrefix ? projectExecutionContextPrefix({
    context: projectedContext, referenceMessages, catalogMessages, activationMessages,
    latestContinuationGroup: latestGroup,
    ...(operationSupervisionEvidenceMessage ? { supervisionMessage: operationSupervisionEvidenceMessage } : {}),
  }) : projectedContext;
  const promptCacheBoundaryBeforeMessage = useStablePrefix
    ? findExecutionActivationBoundary(context.messages, referenceMessages.filter((message) => !catalogMessages.includes(message))) : undefined;
  return Object.freeze({
    ...(useStablePrefix ? { stableDecisionWire: true } : {}),
    ...(promptCacheBoundaryBeforeMessage ? { promptCacheBoundaryBeforeMessage } : {}),
    context,
    messages: appendRequestSteeringContext(
      context.messages,
      options.steeringSnapshot,
    ),
    format,
    contract,
    modelStep: EXECUTION_AGENT_DECISION_MODEL_STEP,
    capabilityCatalogGroups,
    capabilities,
    eligibleSessionArtifactPaths,
    ...(basketCandidates ? { basketCandidates } : {}),
  });
}

/**
 * A scope-budget measurement builds this input for a projected copy of the call. Supervision
 * evidence binds to the ledger's own frame, which carries the same call identity and activation.
 */
function resolveLedgerCallFrame(head: RoleCallLedgerHead, call: RoleCallFrame): RoleCallFrame {
  return head.state.calls.find(({ callId }) => callId === call.callId) ?? call;
}

export function projectEligibleSessionArtifactPaths(
  sessionArtifactPaths: readonly string[] | undefined,
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): readonly string[] {
  if (!sessionArtifactPaths || sessionArtifactPaths.length === 0) {
    return Object.freeze([]);
  }
  const currentRequestTargets = new Set(
    head.state.capabilityExecutions
      .filter(
        (execution) =>
          execution.callId === call.callId && execution.status === "settled",
      )
      .flatMap((execution) =>
        (execution.references ?? [])
          .filter((reference) => reference.kind === "tool_target")
          .map((reference) => reference.target),
      ),
  );
  return Object.freeze(
    sessionArtifactPaths
      .slice(0, 8)
      .filter((target) => !currentRequestTargets.has(target)),
  );
}
