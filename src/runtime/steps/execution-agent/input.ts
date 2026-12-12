import { projectRetainedResultOffer, projectLookupEvidence } from "./result-range-context.js";
import { shouldUseStableExecutionContextPrefix } from "../../../model-gateway/policy/context-prefix-policy.js";
import { markInvocationContextMessage } from "../../../model-gateway/protocol/invocation-context.js";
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
import { projectExecutionResultBudget, projectExecutionResultBudgetCharacters, resolveExecutionDecisionContextBudget } from "./capability-result-budget.js";
import type { RetainedResultIndex } from "./retained-checkpoint-index.js";
import { buildExecutionDecisionContractMessage } from "./decision-contract-context.js";
import { buildExecutionInputInstructions } from "./input-instructions.js";
import { EXECUTION_LOOKUP_GUIDANCE } from "./evidence-reuse-instructions.js";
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
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import type {
  CapabilityDescriptor,
} from "../../orchestration/capability-adapters/index.js";
import {
  resolveRequestWorkerCapabilities,
  type RequestExecutionScope,
} from "../../request/execution-scope.js";
import { projectToolSearchResult } from "./tool-search.js";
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
  codeModeId,
  resolveExecutionCapabilityScope,
  type ExecutionCapabilityScope,
} from "./capability-scope.js";
import {
  type ExecutionObservationGuidance,
} from "./observation-guidance.js";
import {
  buildExecutionContinuation,
  buildExecutionDecisionStateMessage,
} from "./state-context.js";

export type ExecutionAgentInput = Readonly<{
  /** The decision's instructions, catalogs and automatic memory without user or execution evidence. */
  fixedContextMessages(): readonly ChatMessage[];
  context: RequestContextProjection;
  messages: ReturnType<typeof appendRequestSteeringContext>;
  format: ModelGatewayJsonSchemaFormat;
  contract: ExecutionAgentDecisionContractOptions;
  modelStep: typeof EXECUTION_AGENT_DECISION_MODEL_STEP;
  capabilities: readonly CapabilityDescriptor[];
  eligibleSessionArtifactPaths: readonly string[];
  basketCandidates?: BasketCandidateProjection;
  retainedIndex?: RetainedResultIndex;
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
  deferPassiveMemoryAuthoring?: boolean;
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
  const scope = options.capabilityScope ?? resolveExecutionCapabilityScope(request, options);
  const { capabilities, remainingExecutions, allowToolSearch } = scope;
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
  const deferMemoryAuthoring = options.deferPassiveMemoryAuthoring === true && memoryContext?.authoringEnabled === true;
  const directResponse = resolveDirectResponseOffer(request, options.head, options.call, deferMemoryAuthoring);
  const automaticMemoryMessage = memoryRecallMessage ? undefined : memoryContext?.memoryMessage;
  const workPlan = projectExecutionWorkPlanOptions(options.head, options.call);
  const directMemoryAuthoring = canAuthorDirectResponseMemory(directResponse.maxLength, memoryContext)
    ? { ...(memoryContext.authoringContext ? { context: memoryContext.authoringContext } : {}) }
    : undefined;
  const budget = resolveExecutionDecisionContextBudget(request);
  const resultBudget = projectExecutionResultBudget(budget);
  const resultOffer = projectRetainedResultOffer(request, options.head, options.call, options.steeringSnapshot.version, budget);
  const finding = projectLookupEvidence(request, options.head, options.call, options.steeringSnapshot.version, "decision").latest;
  const discovery = options.call.capabilityDiscovery;
  const contract = Object.freeze({
    ...(resultOffer?.mayRead ? { allowResultRange: true } : {}),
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
    allowToolSearch,
    codeModeEntryOperationIds: scope.codeModeEntryOperationIds,
    codeModeOperationIds: scope.codeModeOperationIds,
    selectToolsToKeep: discovery?.selectionPending === true && capabilities.length > 0,
    ...(discovery?.selectionPending ? {
      // Prior checkpoints can include the reserved wrapper ID among their ranked hits.
      retainableToolIds: discovery.capabilityIds.filter(id => id !== codeModeId),
    } : {}),
    eligibleControlsEvidenceExecutionIds:
      projectEligibleControlsEvidenceExecutionIds(options.head, options.call),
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
    ? projectStableExecutionDecisionFormat(contract, capabilities)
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
      allowToolSearch,
      hasControlsEvidenceSelection,
      hasExecutionHistoryReference: hasExecutionHistoryReference(request.sessionMemory),
      allowPlanner: options.allowPlanner,
      availableAuditCriterionCount: availableAuditCriterionIds.length,
      allowRespond: true,
      allowUserInteraction: contract.allowUserInteraction,
      includeAcknowledgement: options.includeAcknowledgement,
      includeTitle: options.includeTitle,
      includeWorkingDirectory: options.call.workingDirectory === undefined,
  };
  const resultBudgetCharacters = projectExecutionResultBudgetCharacters(resultBudget);
  const instructionContext = buildExecutionInputInstructions({
    request, options: instructionOptions, capabilities,
    observationGuidance: options.observationGuidance ?? [],
    directResponseMaxLength: directResponse.maxLength,
    directMemoryAuthoring: directMemoryAuthoring !== undefined,
    stablePrefix: useStablePrefix, resultBudgetCharacters,
  });
  const operationSupervisionEvidenceMessage =
    buildImmediateOperationSupervisionEvidenceMessage(
      options.head,
      options.call,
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
  const searchResult = allowToolSearch ? projectToolSearchResult(request, options.call, scope) : undefined;
  const activationMessages = [
    ...(useStablePrefix ? instructionContext.referenceMessages : []),
    ...(useStablePrefix && searchResult ? [searchResult] : []),
    ...(interactionContext ? [interactionContext] : []),
    ...(filesystemMessage ? [filesystemMessage] : []),
    ...(directMemoryMessage ? [directMemoryMessage] : []),
    stateMessage,
    ...(operationSupervisionEvidenceMessage ? [operationSupervisionEvidenceMessage] : []),
    ...(useStablePrefix ? [buildExecutionDecisionContractMessage({
      requestId: request.requestId, callId: options.call.callId,
      activationCount: options.call.activationCount, instructions: instructionOptions,
      contract, remainingExecutions, resultBudgetCharacters,
    })] : []),
  ];
  const referenceMessages = useStablePrefix ? [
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
    ...(searchResult ? [searchResult] : []),
  ];
  const { messages: continuationMessages, latestGroup } = buildExecutionContinuation(
    options.head,
    options.call,
    projectMemoryRecallContinuations(memoryRecallMessage),
    childContinuations,
    resultBudget,
  );
  const retainedEvidence = [...(resultOffer?.mayRead ? [resultOffer.message] : []), ...(finding ? [finding] : [])];
  const lookupGuidance: ChatMessage | undefined = instructionOptions.hasCapabilities
    ? markInvocationContextMessage({ role: "system", content: EXECUTION_LOOKUP_GUIDANCE }) : undefined;
  const decisionTail = lookupGuidance ? [...retainedEvidence, lookupGuidance] : retainedEvidence;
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
    continuationMessages: [...continuationMessages, ...decisionTail],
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
  const skillsMessage: ChatMessage | undefined = useStablePrefix && skillsProjection.trim()
    ? { role: "system", content: skillsProjection } : undefined;
  if (skillsMessage) {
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
  let currentUserMessage: ChatMessage | undefined;
  const projectedContext = projectRequestContext({
    ...contextInput,
    instructions: instructionsWithSkills,
    onCurrentMessageProjected: message => { currentUserMessage = message; },
  });
  const context = useStablePrefix ? projectExecutionContextPrefix({
    context: projectedContext, referenceMessages, catalogMessages: [], activationMessages,
    latestContinuationGroup: [...latestGroup, ...decisionTail],
    ...(operationSupervisionEvidenceMessage ? { supervisionMessage: operationSupervisionEvidenceMessage } : {}),
  }) : projectedContext;
  const promptCacheBoundaryBeforeMessage = useStablePrefix
    ? findExecutionActivationBoundary(context.messages, referenceMessages) : undefined;
  return Object.freeze({
    fixedContextMessages() {
      const fixed = new Set([
        context.messages[0], searchResult, ...instructionContext.referenceMessages,
        skillsMessage, automaticMemoryMessage, directMemoryMessage, lookupGuidance,
      ]);
      // Preserve the provider's placement of system/user boundaries. The placeholder is count-only.
      return context.messages.flatMap((message): ChatMessage[] => {
        if (message === currentUserMessage) return [{ role: "user", content: "." }];
        return fixed.has(message) ? [message] : [];
      });
    },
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
    capabilities,
    eligibleSessionArtifactPaths,
    ...(basketCandidates ? { basketCandidates } : {}),
    ...(resultOffer?.hidesSources ? { retainedIndex: { message: resultOffer.message, passive: !resultOffer.mayRead } } : {}),
  });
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
