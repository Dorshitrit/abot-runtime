import type { ConversationMemoryAuthoringContext } from "../../long-term-memory/conversation-authoring/context.js";
import { projectExecutionChildContinuations } from "./child-continuation.js";
import { buildSparkConversationInstructions } from "../../context/spark-conversation-policy.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RequestContextProjection } from "../../context/request-context-contracts.js";
import { projectRequestContext } from "../../context/request-context.js";
import { buildRequestTemporalContextMessage } from "../../context/request-temporal-context.js";
import { chatAttachmentReferences } from "../../context/chat-attachment-reference.js";
import { projectScheduledExecutionContext } from "../../context/scheduled-execution-context.js";
import { projectRootSessionMemory } from "../../context/session-memory/root-projection.js";
import { CONVERSATION_MEMORY_RESPONSE_GUIDANCE } from "../../long-term-memory/conversation-authoring/prompt.js";
import { buildImmediateOperationSupervisionEvidenceMessage } from "../../context/operation-supervision-evidence.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
} from "../../orchestration/role-calls/index.js";
import { createRootAuthoredResponseFormat } from "../../orchestration/final-response/format.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import { appendRequestSteeringContext } from "../../request/request-steering-context.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import { EXECUTION_AGENT_RESPONSE_MODEL_STEP } from "./contracts.js";
import { buildExecutionAgentResponseInstructions, EXECUTION_CLARIFICATION_GUIDANCE } from "./response-prompt.js";
import { automationResponseFormat } from "../../request/automation-output-contract.js";
import {
  buildExecutionContinuationMessages,
  buildExecutionResponseStateMessage,
} from "./state-context.js";

export const EXECUTION_RESPONSE_ASSIGNMENT_MESSAGE_KIND =
  "runtime_execution_response_assignment_v1" as const;

export function buildExecutionAgentResponseInput(
  request: RequestExecutionSeed,
  options: Readonly<{
    head: RoleCallLedgerHead;
    call: RoleCallFrame;
    steeringSnapshot: RequestSteeringSnapshot;
    memoryAuthoringMaxResponseChars?: number;
    longTermMemoryMessage?: ChatMessage;
    memoryAuthoringContext?: ConversationMemoryAuthoringContext;
    responseGuidance?: string;
  }>,
): Readonly<{
  context: RequestContextProjection;
  referenceAnchor: ChatMessage;
  messages: ChatMessage[];
  modelStep: typeof EXECUTION_AGENT_RESPONSE_MODEL_STEP;
}> {
  if (
    options.head.state.requestId !== request.requestId ||
    options.head.state.phase !== "running" ||
    options.head.state.rootCallId !== options.call.callId ||
    options.head.state.activeCallId !== options.call.callId ||
    options.call.status !== "active"
  ) {
    throw new Error("execution_agent_response_head_invalid");
  }
  const budget = resolveModelContextBudget({
    runnerConfig: request.runnerConfig,
    agentMode: request.agentMode,
    modelStep: EXECUTION_AGENT_RESPONSE_MODEL_STEP,
    ...(request.modelPreference
      ? { modelPreference: request.modelPreference }
      : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
  });
  const childContinuations = projectExecutionChildContinuations(options.head, options.call);
  const continuationMessages = buildExecutionContinuationMessages(
    options.head,
    options.call,
    [],
    childContinuations,
  );
  const operationSupervisionEvidenceMessage =
    buildImmediateOperationSupervisionEvidenceMessage(
      options.head,
      options.call,
    );
  const sessionMemory = projectRootSessionMemory(request);
  const interactionContext = request.userInteractions?.projectContext();
  const automationFormat = automationResponseFormat(request.automationOutputContract);
  const scheduledExecution = projectScheduledExecutionContext(
    request,
    [buildExecutionAgentResponseInstructions(
      options.memoryAuthoringMaxResponseChars !== undefined, options.memoryAuthoringContext,
    ),
    request.longTermMemory?.enabled
      ? CONVERSATION_MEMORY_RESPONSE_GUIDANCE
      : "For a simple save request, give a one-line status in the user’s language. Use “Saved — <fact>” only for a matching successful write. Describe a failed or uncertain attempt as such. No commitments about future recall.",
    ...(options.responseGuidance ? [options.responseGuidance] : []),
    ...(!request.scheduledExecution && !automationFormat && request.sessionKind !== "spark"
      ? [EXECUTION_CLARIFICATION_GUIDANCE] : []),
    ...buildSparkConversationInstructions(request.sessionKind), ...(automationFormat
      ? ["Return one JSON object matching the automation result schema, with no surrounding text."]
      : [])].join("\n"),
    "response",
  );
  const assignment = buildExecutionResponseAssignmentMessage(
    options.head, options.call, options.steeringSnapshot, options.memoryAuthoringMaxResponseChars !== undefined,
  );
  const context = projectRequestContext({
    instructions: scheduledExecution.instructions,
    ...sessionMemory,
    ...(automationFormat
      ? { format: automationFormat }
      : options.memoryAuthoringMaxResponseChars !== undefined
      ? {
          format: createRootAuthoredResponseFormat(
            options.memoryAuthoringMaxResponseChars, options.memoryAuthoringContext,
          ),
        }
      : {}),
    prompt: request.prompt,
    ...(request.attachments ? { attachments: request.attachments } : {}),
    referenceMessages: [
      ...(interactionContext ? [interactionContext] : []),
      ...scheduledExecution.referenceMessages,
      ...chatAttachmentReferences(request.attachmentContext, "answer"),
      ...(request.temporalContext ? [buildRequestTemporalContextMessage(request.temporalContext)] : []),
      assignment,
      buildExecutionResponseStateMessage(
        options.head, options.call, childContinuations.map(({ resultRef }) => resultRef),
      ),
      ...(operationSupervisionEvidenceMessage
        ? [operationSupervisionEvidenceMessage]
        : []),
      ...(options.longTermMemoryMessage ? [options.longTermMemoryMessage] : []),
      ...(options.memoryAuthoringContext ? [options.memoryAuthoringContext.message] : []),
    ],
    continuationMessages,
    deferCompactionFailure: true,
    budget,
    diagnostic: {
      requestId: request.requestId,
      modelStep: EXECUTION_AGENT_RESPONSE_MODEL_STEP,
      callId: options.call.callId,
    },
    onEvent: request.onEvent,
  });
  return Object.freeze({
    context,
    referenceAnchor: assignment,
    messages: appendRequestSteeringContext(
      context.messages,
      options.steeringSnapshot,
    ),
    modelStep: EXECUTION_AGENT_RESPONSE_MODEL_STEP,
  });
}

function buildExecutionResponseAssignmentMessage(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  steeringSnapshot: RequestSteeringSnapshot,
  longTermMemoryEnabled: boolean,
): ChatMessage {
  return Object.freeze({
    role: "user" as const,
    content: JSON.stringify({
      kind: EXECUTION_RESPONSE_ASSIGNMENT_MESSAGE_KIND,
      authority: "runtime_assignment",
      purpose: "present_accepted_respond_decision",
      requestId: head.state.requestId,
      stateRevision: head.revision,
      callId: call.callId,
      activationCount: call.activationCount,
      steeringVersion: steeringSnapshot.version,
      completionKind: "respond",
      outputContract: longTermMemoryEnabled
        ? "structured_root_authored_response"
        : "raw_user_facing_text_only",
      presenceEffect:
        "presentation_scope_only_not_user_intent_or_action_authority",
    }),
  });
}
