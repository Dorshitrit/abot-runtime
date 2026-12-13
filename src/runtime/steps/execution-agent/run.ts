import { selectRetainedResultView } from "./result-range-context.js";
import { emitRuntimeStatus } from "../../events/runtime-status.js";
import { captureModelInvocationTimeMessage } from "../../context/model-invocation-time.js";
import { projectExecutionAgentMemory } from "../../long-term-memory/initial-context.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { resolveMemoryRecallSteeringVersion } from "../../long-term-memory/recall-binding.js";
import { invokeStructuredModelStep } from "../../model/invoke-structured-step.js";
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import { createRoleCapabilitySelectionProjection } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import type {
  ExecutionAgentCapabilityInvocation,
  ExecutionAgentDecision,
  ExecutionAgentDecisionOutcome,
  ExecutionAgentKernelDecision,
  ExecutionAgentResolvedDecision,
} from "./contracts.js";
import {
  EXECUTION_AGENT_DECISION_MODEL_STEP,
  EXECUTION_AGENT_RESPONSE_MODEL_STEP,
} from "./contracts.js";
import { createExecutionAgentCompactionController } from "./compaction.js";
import { createSessionMemoryAwareCompactionController } from "../../context/session-memory/index.js";
import { buildExecutionAgentInput } from "./input.js";
import { resolveToolSearch } from "./tool-search.js";
import { isExecutionMemoryAuthoringDeferred, shouldDeferExecutionMemoryAuthoring } from "./decision-context-pressure.js";
import { resolveExecutionCapabilityScope } from "./capability-scope.js";
import { resolveExecutionAgentNestedOperationAdmission } from "./code-mode-scope.js";
import { resolveExecutionDecisionRepairFormat } from "./decision-repair-format.js";
import { loadExecutionObservationGuidance } from "./observation-guidance.js";
import { parseExecutionAgentDecisionOutput } from "./parser.js";
import { parseStableExecutionAgentDecisionOutput } from "./stable-decision-wire.js";
import { refineExecutionCapabilityInvocations } from "./refinement.js";
import { pendingPayloadEvidence, payloadEvidenceReconsiderationMessages } from "./payload-evidence-reconsideration.js";
import { resolveRefinementFailureCause } from "./refinement-reconsideration.js";
import type { ChatMessage } from "../../../model-gateway/types.js";

type RunExecutionAgentDecisionOptions = Readonly<{
  head: RoleCallLedgerHead;
  call: RoleCallFrame;
  steeringSnapshot: RequestSteeringSnapshot;
  includeAcknowledgement: boolean;
  includeTitle: boolean;
  allowPlanner: boolean;
  allowAuditor: boolean;
  memoryRecallMessage?: ChatMessage;
  evidenceReconsidered?: true;
  codeModeOperationIds?: readonly string[];
}>;

export async function runExecutionAgentDecision(
  request: RequestExecutionScope,
  options: RunExecutionAgentDecisionOptions,
): Promise<ExecutionAgentDecisionOutcome> {
  assertBoundModelStepSteeringCurrent(
    resolveRequestSteeringInbox(request.requestSteering),
    resolveMemoryRecallSteeringVersion(
      options.memoryRecallMessage,
      request.requestId,
      options.call.callId,
    ),
  );
  assertBoundModelStepSteeringCurrent(
    resolveRequestSteeringInbox(request.requestSteering),
    options.steeringSnapshot.version,
  );
  emitRuntimeStatus(request, {
    stage: "supervisor",
    phase: "working",
    message: "Processing the request...",
  });
  const memoryContext = projectExecutionAgentMemory(
    request, options.head.state.initialMemory, options.steeringSnapshot, options.memoryRecallMessage,
  );
  const deferPassiveMemoryAuthoring = isExecutionMemoryAuthoringDeferred(request, options.call.callId);
  const scopeOptions = { ...options, memoryContext, deferPassiveMemoryAuthoring };
  const capabilityScope = resolveExecutionCapabilityScope(request, options);
  const observationGuidance = await loadExecutionObservationGuidance(request, capabilityScope);
  const inputOptions = { ...scopeOptions, capabilityScope, observationGuidance };
  let input = buildExecutionAgentInput(request, inputOptions);
  if (!deferPassiveMemoryAuthoring && await shouldDeferExecutionMemoryAuthoring(
    request, options.call.callId, capabilityScope, input,
    () => assertBoundModelStepSteeringCurrent(resolveRequestSteeringInbox(request.requestSteering), options.steeringSnapshot.version),
  )) {
    input = buildExecutionAgentInput(request, { ...inputOptions, deferPassiveMemoryAuthoring: true });
  }
  const decide = (messages: ChatMessage[]) => invokeStructuredModelStep({
    request,
    boundSteeringVersion: options.steeringSnapshot.version,
    modelStep: input.modelStep,
    format: input.format,
    messages,
    ...(input.stableDecisionWire ? {
      createInvocationTailMessages: () => [captureModelInvocationTimeMessage(request.temporalContext?.timeZone)],
    } : {}),
    ...(input.promptCacheBoundaryBeforeMessage
      ? { promptCacheBoundaryBeforeMessage: input.promptCacheBoundaryBeforeMessage } : {}),
    ...(input.basketCandidates ? { optionalContextProjection: input.basketCandidates.remove } : {}),
    contextCompaction: createSessionMemoryAwareCompactionController(
      request,
      createExecutionAgentCompactionController(request, {
        consumer: input.modelStep,
        retainedIndex: input.retainedIndex,
        call: options.call,
        steeringSnapshot: options.steeringSnapshot,
        head: options.head,
        allowedConsumers: Object.freeze([
          EXECUTION_AGENT_DECISION_MODEL_STEP,
          EXECUTION_AGENT_RESPONSE_MODEL_STEP,
        ]),
      }),
    ),
    timeoutReason: "execution_agent_decision_timeout",
    invalidOutputReason: "invalid_execution_agent_decision",
    resolveRepairFormat: resolveExecutionDecisionRepairFormat,
    parse: (text) => {
      const parsed = input.stableDecisionWire
        ? parseStableExecutionAgentDecisionOutput(text, input.contract, input.format)
        : parseExecutionAgentDecisionOutput(text, input.contract);
      return parsed.ok
        ? Object.freeze({
            ok: true as const,
            decision: Object.freeze({
              decision: parsed.decision,
              steeringVersion: options.steeringSnapshot.version,
            }),
          })
        : parsed;
    },
  });
  let accepted = await decide(input.messages);
  let reconsidered = options.evidenceReconsidered ?? false;
  if (accepted.decision.action === "respond") {
    const pending = pendingPayloadEvidence(options.head, options.call, accepted.steeringVersion);
    if (pending?.mayReconsider && !reconsidered) {
      reconsidered = true;
      accepted = await decide([...input.messages, ...payloadEvidenceReconsiderationMessages(
        pending, request.requestId, options.call.callId, accepted.steeringVersion,
      )]);
    }
    if (pending && accepted.decision.action === "respond") {
      return { decision: { action: "blocked", response: `The requested change was not made. Its author reported missing evidence: ${pending.origins[0]!.reportedNeed}` },
        steeringVersion: accepted.steeringVersion };
    }
  }
  const acceptedDecision = accepted.decision;
  if (acceptedDecision.action === "enter_code_mode") {
    return runExecutionAgentDecision(request, { ...options, codeModeOperationIds: acceptedDecision.operationIds, evidenceReconsidered: reconsidered || undefined });
  }
  if (acceptedDecision.action === "read_result_lines" || acceptedDecision.action === "search_result_text") {
    selectRetainedResultView(request, options.call, accepted.steeringVersion, acceptedDecision, options.head, input.retainedIndex?.message);
    return runExecutionAgentDecision(request, { ...options, codeModeOperationIds: undefined, evidenceReconsidered: reconsidered || undefined });
  }
  if (acceptedDecision.action === "search_tools") {
    return { decision: resolveToolSearch(request, acceptedDecision), steeringVersion: accepted.steeringVersion };
  }
  const decision = await refineExecutionAgentDecision(
    request,
    options,
    input.capabilities,
    input.eligibleSessionArtifactPaths,
    acceptedDecision,
  );
  const admission = decision.action === "invoke_capability" || decision.action === "invoke_capabilities"
    ? resolveExecutionAgentNestedOperationAdmission(request, options.call, decision, capabilityScope.codeModeOperationIds) : undefined;
  return Object.freeze({
    decision,
    ...(admission ? { nestedOperationAdmission: admission } : {}),
    steeringVersion: accepted.steeringVersion,
  });
}

export async function refineExecutionAgentDecision(
  request: RequestExecutionScope,
  options: Readonly<{
    head: RoleCallLedgerHead;
    call: RoleCallFrame;
    steeringSnapshot: RequestSteeringSnapshot;
  }>,
  capabilities: ReturnType<typeof buildExecutionAgentInput>["capabilities"],
  eligibleSessionArtifactPaths: ReturnType<
    typeof buildExecutionAgentInput
  >["eligibleSessionArtifactPaths"],
  decision: ExecutionAgentKernelDecision,
): Promise<ExecutionAgentResolvedDecision> {
  if (
    decision.action !== "invoke_capability" &&
    decision.action !== "invoke_capabilities"
  ) {
    return decision;
  }
  const invocations =
    decision.action === "invoke_capability" ? [decision] : decision.invocations;
  let refined: Awaited<ReturnType<typeof refineExecutionCapabilityInvocations>>;
  try {
    refined = await refineExecutionCapabilityInvocations(request, {
      head: options.head,
      call: options.call,
      workingDirectory:
        options.call.workingDirectory ?? decision.workingDirectory,
      capabilities,
      eligibleSessionArtifactPaths,
      invocations,
      steeringSnapshot: options.steeringSnapshot,
    });
  } catch (error: unknown) {
    request.abortSignal.throwIfAborted();
    const cause = resolveRefinementFailureCause(error);
    if (!cause) throw error;
    assertBoundModelStepSteeringCurrent(
      resolveRequestSteeringInbox(request.requestSteering),
      options.steeringSnapshot.version,
    );
    return reconsiderCapabilitySelection(options, decision, invocations, cause);
  }
  if (decision.action === "invoke_capability") {
    const {
      operationObjective: _operationObjective,
      controlsEvidenceExecutionIds: _controlsEvidenceExecutionIds,
      ...resolvedDecision
    } = decision;
    return Object.freeze({
      ...resolvedDecision,
      ...refined.invocations[0]!,
    });
  }
  return Object.freeze({
    ...decision,
    invocations: refined.invocations,
  });
}

function reconsiderCapabilitySelection(
  options: Readonly<{
    call: RoleCallFrame;
  }>,
  decision: Extract<
    ExecutionAgentDecision,
    { action: "invoke_capability" | "invoke_capabilities" }
  >,
  invocations: readonly ExecutionAgentCapabilityInvocation[],
  cause: Extract<
    ExecutionAgentResolvedDecision,
    { action: "reconsider_capability_selection" }
  >["cause"],
): ExecutionAgentResolvedDecision {
  const activeCapabilityCatalogGroupIds =
    options.call.workerCapabilityScope?.catalogGroupIds;
  if (!activeCapabilityCatalogGroupIds) {
    throw new Error("execution_capability_reconsideration_scope_missing");
  }
  return Object.freeze({
    action: "reconsider_capability_selection" as const,
    selection: createRoleCapabilitySelectionProjection({
      action: decision.action,
      invocations,
      workingDirectory:
        options.call.workingDirectory ?? decision.workingDirectory ?? null,
      activeCapabilityCatalogGroupIds,
    }),
    cause,
  });
}
