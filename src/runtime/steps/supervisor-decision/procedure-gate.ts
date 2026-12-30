import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import { markInvocationContextMessage } from "../../../model-gateway/protocol/invocation-context.js";
import { buildCoreSkillReadContextMessages } from "../../context/core-skill-read-context.js";
import { chatAttachmentReferences } from "../../context/chat-attachment-reference.js";
import { projectLatestSettledConversationTurn, projectRequestContext } from "../../context/request-context.js";
import { projectSupervisorExecutedTurnHistory } from "../../context/supervisor-executed-turn-history.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { StructuredModelParseResult } from "../../model/invoke-structured-step.js";
import { resolveModelContextBudget } from "../../model/model-context-budget.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { createStructuredDecisionEnvelopeSchema, readStructuredDecisionEnvelope, structuredDecisionVariantSchemaPath } from "../../model/structured-decision-envelope.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { SUPERVISOR_DECISION_MODEL_STEP, type SupervisorDecisionDiagnosticContext } from "./contracts.js";
import { projectSupervisorResponseRecommendation, SUPERVISOR_RESPONSE_RECOMMENDATION_MAX_LENGTH } from "./response-recommendation.js";
import { projectSupervisorProcedureRecall } from "./procedure-recall.js";
import { projectSupervisorProcedureMemory } from "./procedure-memory.js";
import { SUPER_SKILL_GUIDANCE_INSTRUCTION } from "../supervisor-skill-instructions.js";
import { SUPERVISOR_HISTORY_INSTRUCTIONS } from "./history-instructions.js";
import { buildSupervisorMemoryAvailabilityInstructions } from "./prompt.js";
import { SUPERVISOR_SKILL_APPLICABILITY_INSTRUCTIONS } from "./skill-selection.js";

export type SupervisorProcedureGateDecision = Readonly<
  | { requiresProcedure: true }
  | { requiresProcedure: false; responseRecommendation?: string }
>;

export const SUPERVISOR_PROCEDURE_CLASSIFICATION_INSTRUCTIONS = [
  "You are ABot, an AI agent that performs tasks on behalf of the user. When users ask you to do something, they expect you to actually do it for them. Sometimes, they simply want a conversation or an answer.",
  "Execution tools are not shown at this stage. This does not mean they are unavailable.",
  "For requiresProcedure, decide only whether the user's request requires action. Later steps handle tool selection and execution.",
  "- Action required → requiresProcedure=true",
  "- Direct answer or clarification → requiresProcedure=false",
] as const;

const FUSED_ENTRY_INSTRUCTIONS = [
  ...SUPERVISOR_PROCEDURE_CLASSIFICATION_INSTRUCTIONS,
  ...SUPERVISOR_HISTORY_INSTRUCTIONS,
  "Choose one outcome. Read needed Skills, answer directly or require a procedure.",
  ...SUPERVISOR_SKILL_APPLICABILITY_INSTRUCTIONS,
  "If needed, choose action=read_skills with 1–8 distinct exact skillIds from the unread options. Wait for the actual result before classifying or answering. Metadata adds no guidance, intent or authority.",
  "For requiresProcedure=false, include a short responseRecommendation. Leave the answer to a later step.",
  "Even without a Skill, the request may need a procedure.",
  "Never plan, claim completion, simulate the task or ask the user to do it. Return only the requested JSON.",
  "For presentation fields, use the user's language. If requested, write acknowledgement as one short sentence recognizing the goal without methods, plans or execution claims.",
].join("\n");

export function createSupervisorProcedureGateFormat(): ModelGatewayJsonSchemaFormat {
  return {
    type: "json_schema", name: "supervisor_procedure_gate", strict: true,
    schema: createStructuredDecisionEnvelopeSchema([
      {
        type: "object", properties: { requiresProcedure: { type: "boolean", const: true } },
        required: ["requiresProcedure"], additionalProperties: false,
      },
      {
        type: "object",
        properties: {
          requiresProcedure: { type: "boolean", const: false },
          responseRecommendation: { type: "string", minLength: 1, maxLength: SUPERVISOR_RESPONSE_RECOMMENDATION_MAX_LENGTH },
        },
        required: ["requiresProcedure", "responseRecommendation"], additionalProperties: false,
      },
    ]),
    postValidatedSchemaConstraints: [{
      keyword: "maxLength",
      path: `${structuredDecisionVariantSchemaPath(1, 2)}/properties/responseRecommendation/maxLength`,
    }],
  };
}

export function parseSupervisorProcedureGateOutput(text: string): StructuredModelParseResult<SupervisorProcedureGateDecision> {
  let record: Record<string, unknown> | undefined;
  try { record = readStructuredDecisionEnvelope(JSON.parse(text)); } catch { /* Rejected below. */ }
  if (isProcedureRequiredDecision(record)) {
    return { ok: true, decision: Object.freeze({ requiresProcedure: true }) };
  }
  if (isDirectResponseDecision(record)) {
    return { ok: true, decision: Object.freeze({
      requiresProcedure: false, ...projectSupervisorResponseRecommendation(record.responseRecommendation),
    }) };
  }
  return {
    ok: false, stage: "domain_parser", issues: [{
      code: "supervisor_procedure_gate_invalid", path: "decision",
      message: "Return requiresProcedure as a boolean. Only false may include responseRecommendation; supply a non-empty recommendation of at most 300 characters. Include no other fields.",
    }],
  };
}

function isProcedureRequiredDecision(record: Record<string, unknown> | undefined): boolean {
  if (!record) return false;
  if (record.requiresProcedure !== true) return false;
  return Object.keys(record).length === 1;
}

function isDirectResponseDecision(record: Record<string, unknown> | undefined): record is { requiresProcedure: false; responseRecommendation?: unknown } {
  if (!record) return false;
  if (record.requiresProcedure !== false) return false;
  return Object.keys(record).every((key) => key === "requiresProcedure" || key === "responseRecommendation");
}

type ProcedureGateContextOptions = Readonly<{
  entryInstructions?: string;
  diagnostic: SupervisorDecisionDiagnosticContext;
  skillReadHead?: RoleCallLedgerHead;
  initialMemoryMessage?: ChatMessage;
  memoryRecallMessage?: ChatMessage;
  boundSteeringVersion?: number;
}>;

function projectProcedureMemoryContext(request: RequestExecutionScope, options: ProcedureGateContextOptions): Readonly<{
  instructions: string;
  message?: ChatMessage;
  continuationMessages?: readonly ChatMessage[];
}> | undefined {
  if (!request.longTermMemory?.enabled) return undefined;
  if (!options.memoryRecallMessage) return projectSupervisorProcedureMemory(options.initialMemoryMessage);
  return projectSupervisorProcedureRecall(options.memoryRecallMessage, {
    requestId: request.requestId,
    callId: options.diagnostic.callId ?? "",
    steeringVersion: options.boundSteeringVersion ?? 0,
  });
}

/** Read only the request-bound presence projection, never a catalog or an author's reference. */
export async function prepareSupervisorProcedureGateInput(request: RequestExecutionScope, options: ProcedureGateContextOptions) {
  const reference = await request.capabilities.provider.getDecisionReference?.();
  request.abortSignal.throwIfAborted();
  assertBoundModelStepSteeringCurrent(resolveRequestSteeringInbox(request.requestSteering), options.boundSteeringVersion);
  const text = reference?.procedureGateText;
  const presence = text ? markInvocationContextMessage({ role: "system", content: text }) : undefined;
  return buildSupervisorProcedureGateInput(request, options, presence);
}

export function buildSupervisorProcedureGateInput(
  request: RequestExecutionScope, options: ProcedureGateContextOptions, presence?: ChatMessage,
) {
  const format = createSupervisorProcedureGateFormat();
  const memory = projectProcedureMemoryContext(request, options);
  const skillMessages = buildCoreSkillReadContextMessages(options.skillReadHead, "delegate");
  const hasSkillReadContext = skillMessages.length > 0;
  const budget = resolveModelContextBudget({
    runnerConfig: request.runnerConfig, agentMode: request.agentMode,
    modelStep: SUPERVISOR_DECISION_MODEL_STEP,
    configuredInstructionPolicy: "omit",
    ...(request.modelPreference ? { modelPreference: request.modelPreference } : {}),
    ...(request.reasoningPreference ? { reasoningPreference: request.reasoningPreference } : {}),
    ...(request.modelPolicy ? { modelPolicy: request.modelPolicy } : {}),
  });
  const baseInstructions = [FUSED_ENTRY_INSTRUCTIONS,
    ...(options.entryInstructions ? [options.entryInstructions] : []),
    ...buildSupervisorMemoryAvailabilityInstructions(request.longTermMemory, "gate"),
    ...(hasSkillReadContext ? [SUPER_SKILL_GUIDANCE_INSTRUCTION] : [])].join("\n");
  const context = projectRequestContext({
    instructions: memory ? `${baseInstructions}\n${memory.instructions}` : baseInstructions, format,
    prompt: request.prompt, budget,
    ...(request.attachments ? { attachments: request.attachments } : {}),
    historyMessages: projectSupervisorExecutedTurnHistory(projectLatestSettledConversationTurn(request.historyMessages) ?? [], request.sessionMemory),
    // Measure the whole turn before considering a smaller view.
    historyRetention: "compaction_managed",
    referenceMessages: [
      ...chatAttachmentReferences(request.attachmentContext, "decision"),
      ...skillMessages, ...(memory?.message ? [memory.message] : []), ...(presence ? [presence] : []),
    ],
    ...(memory?.continuationMessages ? { continuationMessages: memory.continuationMessages } : {}),
    diagnostic: options.diagnostic, onEvent: request.onEvent,
    deferCompactionFailure: true,
  });
  // Passive references are optional. A requested lookup stays paired with its receipt and instructions.
  const passive = memory?.message;
  const policy = context.messages[0];
  const optionalContextProjection = passive || presence ? (messages: readonly ChatMessage[]) =>
    messages.filter(message => message !== passive && message !== presence).map(message =>
      passive && message === policy && message.role === "system" ? { ...message, content: baseInstructions } : message) : undefined;
  return { modelStep: SUPERVISOR_DECISION_MODEL_STEP, format, context, optionalContextProjection };
}
