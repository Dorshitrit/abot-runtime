import { createSupervisorToolEvidence, type SupervisorToolEvidence } from "../../context/supervisor-tool-evidence.js";
import { resolveMemoryRecallSteeringVersion } from "../../long-term-memory/recall-binding.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import { ROLE_CALL_RESPONSE_MAX_LENGTH, type RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import { optionalExpandedMemory } from "../../long-term-memory/projection.js";
import {
  invokeRawFinalResponse,
  type RawModelValidationResult,
} from "../../model/invoke-raw-step.js";
import type { RequestToolResultsView } from "../../context/request-tool-results.js";
import { withSuperFileWriteEvidence } from "../../context/super-file-write-evidence.js";
import { createPolicyModelStepCompactionController } from "../../context/super-compaction/routing.js";
import { superCompactionFailureOwner } from "../../context/super-compaction-failure-owner.js";
import { createSessionMemoryAwareCompactionController } from "../../context/session-memory/index.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import {
  SUPERVISOR_RESPONSE_MODEL_STEP,
  type SupervisorResponseCallIdentity,
  type SupervisorResponseDiagnosticContext,
  type SupervisorResponseResumeContext,
} from "./contracts.js";
import {
  traceSupervisorResponseModelCompleted,
  traceSupervisorResponseModelFailed,
  traceSupervisorResponseModelStarted,
} from "./diagnostics.js";
import {
  buildSupervisorMemoryAuthoringInput,
  buildSupervisorResponseInput,
} from "./input.js";
import { buildSupervisorResponseRepairHint } from "./prompt.js";
import { SUPERVISOR_DECISION_MODEL_STEP } from "../supervisor-decision/contracts.js";
import {
  resolveRequestSteeringInbox,
  type RequestSteeringSnapshot,
} from "../../request/request-steering.js";
import type { AuthoredMemoryCandidates, RootAuthoredResponse } from "../../long-term-memory/contracts.js";
import { authorSupervisorMemoryCandidates } from "./memory-authoring.js";
import {
  canAuthorConversationMemory,
  prepareConversationMemoryAuthoring,
} from "../../long-term-memory/conversation-authoring/context.js";
import {
  assertBoundModelStepSteeringCurrent,
  isModelStepSteeringSuperseded,
} from "../../model/model-step-steering.js";
import {
  automationResponseFormat,
  validateAutomationResponse,
} from "../../request/automation-output-contract.js";

const SUPERVISOR_RESPONSE_MAX_REPAIR_ATTEMPTS = 1;

export async function runSupervisorAuthoredResponse(
  request: RequestExecutionScope,
  options: Readonly<{
    responseRecommendation?: string;
    responseRecommendationOrigin?: "skill_authoring_no_save";
    memoryRecallMessage?: ChatMessage;
    initialMemoryMessage?: ChatMessage;
    call: SupervisorResponseCallIdentity;
    toolResults: RequestToolResultsView;
    skillReadHead?: RoleCallLedgerHead;
    resume?: SupervisorResponseResumeContext;
    steeringSnapshot?: RequestSteeringSnapshot;
    /** Already assessed by the accepted routing activation, including an empty result. */
    memoryCandidates?: AuthoredMemoryCandidates;
  }>,
): Promise<RootAuthoredResponse> {
  const requestSteering = resolveRequestSteeringInbox(request.requestSteering);
  const steeringSnapshot =
    options.steeringSnapshot ?? requestSteering.snapshot();
  const memoryEnabled = request.longTermMemory?.enabled === true;
  const memoryAuthoringVersion =
    memoryEnabled && (request.longTermMemory?.learning || options.memoryCandidates !== undefined)
      ? steeringSnapshot.version
      : undefined;
  const boundSteeringVersion =
    resolveMemoryRecallSteeringVersion(
      options.memoryRecallMessage,
      request.requestId,
      options.call.callId,
    ) ??
    memoryAuthoringVersion ??
    (options.responseRecommendation !== undefined
      ? options.steeringSnapshot?.version
      : undefined);
  assertBoundModelStepSteeringCurrent(requestSteering, boundSteeringVersion);
  const memoryToolEvidence = memoryEnabled && options.memoryCandidates === undefined
    ? createSupervisorToolEvidence(request, {
        head: options.skillReadHead,
        callId: options.call.callId,
        toolResults: options.toolResults,
      })
    : undefined;
  const inputOptions = {
    ...options,
    memoryRecallMessage: memoryEnabled ? options.memoryRecallMessage : undefined,
    initialMemoryMessage: memoryEnabled ? options.initialMemoryMessage : undefined,
  };
  const memoryAuthoringContext = memoryEnabled && options.memoryCandidates === undefined
    ? await prepareConversationMemoryAuthoring(request, steeringSnapshot,
        inputOptions.memoryRecallMessage ? undefined : inputOptions.initialMemoryMessage)
    : undefined;
  assertBoundModelStepSteeringCurrent(requestSteering, boundSteeringVersion);
  let memoryCandidates: AuthoredMemoryCandidates = memoryEnabled ? options.memoryCandidates ?? Object.freeze([]) : Object.freeze([]);
  if (options.memoryCandidates === undefined && canAuthorConversationMemory(request, memoryAuthoringContext)) {
    memoryCandidates = await authorSupervisorMemoryCandidates({
        request,
        boundSteeringVersion,
        ...(memoryAuthoringContext ? { memoryAuthoringContext } : {}),
        messages: buildSupervisorMemoryAuthoringInput(request, {
          ...inputOptions,
          ...(memoryToolEvidence ? { supervisorToolEvidence: memoryToolEvidence } : {}),
          memoryAuthoringContext,
        }).context.messages,
        contextCompaction: createSupervisorResponseCompaction(request, options, memoryToolEvidence),
        optionalContextProjection: optionalExpandedMemory(inputOptions.initialMemoryMessage, memoryAuthoringContext),
      });
  }
  const supervisorToolEvidence = createSupervisorToolEvidence(request, {
    head: options.skillReadHead,
    callId: options.call.callId,
    toolResults: options.toolResults,
  });
  const input = buildSupervisorResponseInput(request, {
    ...inputOptions,
    hasProposedMemoryChange: memoryCandidates.memoryChange !== undefined,
    ...(supervisorToolEvidence ? { supervisorToolEvidence } : {}),
  });
  const diagnostic: SupervisorResponseDiagnosticContext = {
    requestId: request.requestId,
    modelStep: SUPERVISOR_RESPONSE_MODEL_STEP,
    ...options.call,
  };
  const startedAt = Date.now();

  traceSupervisorResponseModelStarted({
    diagnostic,
    messageCount: input.context.messages.length,
    messageCharacterCount: input.context.messages.reduce(
      (total, message) => total + message.content.length,
      0,
    ),
  });

  try {
    const answer = await request.capabilities.provider.getAnswerReference?.();
    const compaction = await withSuperFileWriteEvidence(
      createSupervisorResponseCompaction(request, options, supervisorToolEvidence), request,
      { head: options.skillReadHead, callId: options.call.callId, toolResults: options.toolResults },
    );
    // Only the answer receives this offer. Memory authoring, delegated work and history use the original input.
    const after = input.context.messages[0];
    const optionalReference = answer && after ? {
      requiredProfileId: answer.profileId, after, nextStepReserveTokens: 2_048,
      message: { role: "user" as const, content: JSON.stringify(answer.data) },
    } : undefined;
    const { text: finalResponse, ...completion } = await invokeRawFinalResponse({
      request,
      maxResponseChars: options.skillReadHead?.policy.limits.maxResponseChars ?? ROLE_CALL_RESPONSE_MAX_LENGTH,
      modelStep: input.modelStep,
      messages: input.context.messages,
      contextCompaction: optionalReference ? { ...compaction, optionalReference } : compaction,
      optionalContextProjection: optionalExpandedMemory(inputOptions.initialMemoryMessage),
      timeoutReason: "supervisor_response_timeout",
      ...(request.automationOutputContract
        ? { format: automationResponseFormat(request.automationOutputContract) }
        : {}),
      boundSteeringVersion,
      maxRepairAttempts: SUPERVISOR_RESPONSE_MAX_REPAIR_ATTEMPTS,
      validate: request.automationOutputContract
        ? (text) =>
            validateAutomationResponse(request.automationOutputContract!, text)
        : validateSupervisorResponse,
      buildRepairHint: request.automationOutputContract
        ? () =>
            "Return one JSON object matching the requested schema, with no surrounding text."
        : buildSupervisorResponseRepairHint,
    });
    const authored: RootAuthoredResponse = Object.freeze({
      finalResponse,
      memoryCandidates,
      ...completion,
    });
    traceSupervisorResponseModelCompleted({
      diagnostic,
      durationMs: Date.now() - startedAt,
      outputLength: authored.finalResponse.length,
    });
    return authored;
  } catch (error: unknown) {
    if (isModelStepSteeringSuperseded(error)) throw error;
    traceSupervisorResponseModelFailed({
      diagnostic,
      durationMs: Date.now() - startedAt,
      errorType:
        error instanceof Error && error.name ? error.name : typeof error,
    });
    throw error;
  }
}

function createSupervisorResponseCompaction(
  request: RequestExecutionScope,
  options: Readonly<{
    call: SupervisorResponseCallIdentity;
    skillReadHead?: RoleCallLedgerHead;
    toolResults: RequestToolResultsView;
  }>,
  supervisorToolEvidence?: SupervisorToolEvidence,
) {
  return createSessionMemoryAwareCompactionController(
    request,
    createPolicyModelStepCompactionController(request, {
      consumer: SUPERVISOR_RESPONSE_MODEL_STEP,
      supervisorReportHead: options.skillReadHead,
      callerToolResults: options.toolResults,
      ...(supervisorToolEvidence ? { supervisorToolEvidence } : {}),
      superFailureOwner: superCompactionFailureOwner(
        request.executionPolicy.authority,
        {
          requestId: request.requestId,
          callId: options.call.callId,
          parentCallId: options.call.parentCallId,
          contractId: "supervisor",
          invocationAttempt: options.call.invocationAttempt,
          sourceRevision: options.toolResults.sourceRevision,
          modelStep: SUPERVISOR_RESPONSE_MODEL_STEP,
          phase: "compaction",
          scopeId: `role:supervisor:${options.call.callId}:continuation`,
        },
      ),
      call: {
        roleId: "supervisor",
        callId: options.call.callId,
        objective: request.prompt,
      },
      sourceRevision: options.toolResults.sourceRevision,
      allowedConsumers: Object.freeze([
        SUPERVISOR_DECISION_MODEL_STEP,
        SUPERVISOR_RESPONSE_MODEL_STEP,
      ]),
    }, request.executionPolicy.authority),
  );
}

function validateSupervisorResponse(text: string): RawModelValidationResult {
  const response = text.trim();
  const internalEnvelope = response
    ? isInternalSupervisorEnvelope(response)
    : false;
  if (response && !internalEnvelope) {
    return Object.freeze({ ok: true, value: response });
  }
  return Object.freeze({
    ok: false,
    stage: "raw_response",
    issues: Object.freeze([
      Object.freeze({
        code: internalEnvelope
          ? "supervisor_response_internal_envelope"
          : "supervisor_response_empty",
        path: "response",
        message: internalEnvelope
          ? "Return the user-facing result, not an internal Supervisor routing envelope."
          : "Return one non-empty final response to the user.",
      }),
    ]),
    reason: "invalid_supervisor_response",
  });
}

function isInternalSupervisorEnvelope(text: string): boolean {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text) as unknown;
  } catch {
    return false;
  }
  if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
    return false;
  }
  const record = decoded as Record<string, unknown>;
  const nestedDecision = record.decision;
  const decision =
    nestedDecision &&
    typeof nestedDecision === "object" &&
    !Array.isArray(nestedDecision)
      ? (nestedDecision as Record<string, unknown>)
      : record;
  if (decision.action === "respond") return true;
  if (decision.action === "recall_memory") return true;
  if (decision.action !== "invoke_role") return false;
  if (typeof decision.roleId !== "string") return false;
  return typeof decision.objective === "string";
}
