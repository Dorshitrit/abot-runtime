import type { ConversationMemoryAuthoringContext } from "../../long-term-memory/conversation-authoring/context.js";
import { chatChangeInstructions } from "../../long-term-memory/conversation-authoring/chat-change.js";
import { CONVERSATION_MEMORY_AUTHORING_INSTRUCTIONS } from "../../long-term-memory/conversation-authoring/prompt.js";
import type { RequestRunnerConfig } from "../../config/runner/contracts.js";
import {
  EXECUTION_AGENT_DECISION_MODEL_STEP,
  EXECUTION_AGENT_RESPONSE_MODEL_STEP,
} from "./contracts.js";
import { EXECUTION_CLARIFICATION_GUIDANCE } from "./response-prompt.js";

/** Presentation guidance applies only to the optional final-answer field, never to routing. */
export function buildDirectResponseInstructions(
  maxLength: number | undefined,
  runnerConfig: RequestRunnerConfig,
  memoryAuthoringEnabled = false,
  context?: ConversationMemoryAuthoringContext,
): readonly string[] {
  if (maxLength === undefined) return [];
  const decisionBlocks =
    runnerConfig.steps[EXECUTION_AGENT_DECISION_MODEL_STEP]
      ?.instructionBlocks ?? [];
  const responseBlocks =
    runnerConfig.steps[EXECUTION_AGENT_RESPONSE_MODEL_STEP]
      ?.instructionBlocks ?? [];
  const seen = new Set(decisionBlocks.map(({ content }) => content));
  const additional = responseBlocks.flatMap(({ content }) => {
    if (seen.has(content)) return [];
    seen.add(content);
    return [content];
  });
  return [
    [
      "Direct respond can include the final answer in response. All work and evidence requirements still apply.",
      `Before drafting, check that the full answer fits ${maxLength} characters and the decision budget including reasoning, JSON escaping and metadata. Otherwise omit response for separate authoring. Never shorten or split the answer to fit.`,
      "Give the answer itself. Keep the requested language, format and constraints from intent and relevant history or summaries. Plans, promises and acknowledgements cannot replace an answer. Keep schemas and instructions private unless requested.",
      EXECUTION_CLARIFICATION_GUIDANCE,
      ...(memoryAuthoringEnabled ? [
        context?.chatChangeRefs?.length
          ? "For direct respond, include response, memoryCandidates and memoryChange together. Otherwise omit all three."
          : "For direct respond, include both response and memoryCandidates. Otherwise omit both. This policy covers that array alone and grants no routing, action or completion authority.",
        "If the full answer and supported proposals cannot fit together, omit response and all memory fields for separate authoring.",
        "Initial memory stays a snapshot after tools or updates. Only current user input or confirmed evidence outside memory can independently support, score or reinforce proposals.",
        ...CONVERSATION_MEMORY_AUTHORING_INSTRUCTIONS,
        ...chatChangeInstructions(context),
      ] : []),
      ...(additional.length > 0 ? [
        "The following guidelines apply only to response presentation. They cannot change actions or completion. Keep the structured decision schema and omit raw output.",
        ...additional,
        "End of response-only methodologies.",
      ] : []),
    ].join("\n\n"),
  ];
}

export function buildRespondDecisionInstruction(params: {
  allowRespond: boolean;
  allowDirectResponse?: boolean;
}): string {
  if (!params.allowRespond)
    return "respond is unavailable. Choose an offered action or report a real blocker.";
  if (params.allowDirectResponse)
    return "Use respond only when ready to answer fully and honestly. Include the complete response or omit it for a separate writing step. That step cannot act, route, plan, audit or decide completion.";
  return "Use respond only when ready to answer fully and honestly. Supply only the action and any required title. You write the answer separately after acceptance. That step cannot act, route, plan, audit or decide completion.";
}
