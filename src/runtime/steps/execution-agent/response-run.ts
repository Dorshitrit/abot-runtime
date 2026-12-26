import { projectExecutionAgentMemory } from "../../long-term-memory/initial-context.js";
import { optionalExpandedMemory } from "../../long-term-memory/projection.js";
import { resolveMemoryRecallSteeringVersion } from "../../long-term-memory/recall-binding.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import {
  invokeRawFinalResponse,
  type RawModelValidationResult,
} from "../../model/invoke-raw-step.js";
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import {
  EXECUTION_AGENT_DECISION_MODEL_STEP,
  EXECUTION_AGENT_RESPONSE_MAX_LENGTH,
  EXECUTION_AGENT_RESPONSE_MODEL_STEP,
} from "./contracts.js";
import { createExecutionAgentCompactionController, executionReference } from "./compaction.js";
import { createSessionMemoryAwareCompactionController } from "../../context/session-memory/index.js";
import { buildExecutionAgentResponseInput } from "./response-input.js";
import { buildExecutionAgentResponseRepairHint } from "./response-prompt.js";
import type { RootAuthoredResponse } from "../../long-term-memory/contracts.js";
import { invokeRootAuthoredResponse } from "../../orchestration/final-response/invoke.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import {
  automationResponseFormat,
  validateAutomationResponse,
} from "../../request/automation-output-contract.js";

const EXECUTION_AGENT_RESPONSE_MAX_REPAIR_ATTEMPTS = 2;

export async function runExecutionAgentResponse(
  request: RequestExecutionScope,
  options: Readonly<{
    memoryRecallMessage?: ChatMessage;
    head: RoleCallLedgerHead;
    call: RoleCallFrame;
    steeringSnapshot: RequestSteeringSnapshot;
  }>,
): Promise<string> {
  const authored = await runExecutionAgentAuthoredResponse(request, options);
  return authored.finalResponse;
}

export async function runExecutionAgentAuthoredResponse(
  request: RequestExecutionScope,
  options: Readonly<{
    memoryRecallMessage?: ChatMessage;
    head: RoleCallLedgerHead;
    call: RoleCallFrame;
    steeringSnapshot: RequestSteeringSnapshot;
  }>,
): Promise<RootAuthoredResponse> {
  const boundSteeringVersion = options.steeringSnapshot.version;
  const requestSteering = resolveRequestSteeringInbox(request.requestSteering);
  assertBoundModelStepSteeringCurrent(
    requestSteering,
    resolveMemoryRecallSteeringVersion(
      options.memoryRecallMessage,
      request.requestId,
      options.call.callId,
    ),
  );
  assertBoundModelStepSteeringCurrent(requestSteering, boundSteeringVersion);
  const memoryContext = projectExecutionAgentMemory(
    request, options.head.state.initialMemory, options.steeringSnapshot, options.memoryRecallMessage,
  );
  const memoryMessage = options.memoryRecallMessage ?? memoryContext.memoryMessage;
  const maxResponseChars = Math.min(
    EXECUTION_AGENT_RESPONSE_MAX_LENGTH,
    options.head.policy.limits.maxResponseChars,
  );
  const memoryAuthoringContext = memoryContext.authoringContext;
  assertBoundModelStepSteeringCurrent(requestSteering, boundSteeringVersion);
  const memoryAuthoringEnabled = memoryContext.authoringEnabled;
  const input = buildExecutionAgentResponseInput(request, {
    ...options,
    responseGuidance: request.workerCapabilities.responseGuidance?.(),
    ...(memoryAuthoringEnabled
      ? { memoryAuthoringMaxResponseChars: maxResponseChars }
      : {}),
    ...(memoryMessage ? { longTermMemoryMessage: memoryMessage } : {}),
    ...(memoryAuthoringContext
      ? { memoryAuthoringContext }
      : {}),
  });
  const reference = await request.workerCapabilities.provider.getDecisionReference?.();
  const contextCompaction = createSessionMemoryAwareCompactionController(request, {
    optionalReference: executionReference(reference?.optional, input.referenceAnchor, options),
    ...createExecutionAgentCompactionController(request, {
      consumer: input.modelStep,
      call: options.call,
      steeringSnapshot: options.steeringSnapshot,
      head: options.head,
      allowedConsumers: Object.freeze([
        EXECUTION_AGENT_DECISION_MODEL_STEP,
        EXECUTION_AGENT_RESPONSE_MODEL_STEP,
      ]),
    }),
  });
  if (memoryAuthoringEnabled) {
    return invokeRootAuthoredResponse({
      request,
      boundSteeringVersion,
      modelStep: input.modelStep,
      messages: input.messages,
      contextCompaction,
      optionalContextProjection: optionalExpandedMemory(memoryContext.memoryMessage, memoryAuthoringContext),
      timeoutReason: "execution_agent_response_timeout",
      invalidOutputReason: "invalid_execution_agent_authored_response",
      maxResponseChars,
      ...(memoryAuthoringContext ? { memoryAuthoringContext } : {}),
    });
  }
  const { text: finalResponse, ...completion } = await invokeRawFinalResponse({
    request,
    maxResponseChars,
    boundSteeringVersion,
    modelStep: input.modelStep,
    messages: input.messages,
    contextCompaction,
    optionalContextProjection: optionalExpandedMemory(memoryContext.memoryMessage),
    timeoutReason: "execution_agent_response_timeout",
    ...(request.automationOutputContract
      ? { format: automationResponseFormat(request.automationOutputContract) }
      : {}),
    maxRepairAttempts: EXECUTION_AGENT_RESPONSE_MAX_REPAIR_ATTEMPTS,
    validate: (text) =>
      request.automationOutputContract
        ? validateAutomationResponse(request.automationOutputContract, text)
        : validateExecutionAgentResponseText(text, maxResponseChars),
    buildRepairHint: request.automationOutputContract
      ? () =>
          "Return one JSON object matching the requested schema, with no surrounding text."
      : buildExecutionAgentResponseRepairHint,
  });
  return Object.freeze({
    finalResponse,
    memoryCandidates: Object.freeze([]),
    ...completion,
  });
}

function validateExecutionAgentResponseText(
  text: string,
  maxResponseChars: number,
): RawModelValidationResult {
  if (text.trim().length > 0 && text.length <= maxResponseChars) {
    return Object.freeze({ ok: true as const, value: text });
  }
  const empty = text.trim().length === 0;
  return Object.freeze({
    ok: false as const,
    stage: "response_contract",
    issues: Object.freeze([
      Object.freeze({
        code: empty
          ? "execution_agent_response_empty"
          : "execution_agent_response_too_long",
        path: "output",
        message: empty
          ? "Return one complete non-empty user-facing response."
          : `Return the complete response within ${maxResponseChars} characters.`,
      }),
    ]),
    reason: "invalid_execution_agent_response",
  });
}
