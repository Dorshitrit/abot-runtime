import type { AnthropicProjectedMessage } from "./message-projection.js";
import type { AnthropicContentBlock } from "./tool-history.js";

export type AnthropicSystemLayout = Readonly<{
  /** Top-level `system` blocks: profile instructions, then the leading system messages. */
  system: AnthropicContentBlock[];
  messages: AnthropicProjectedMessage[];
}>;

const FOLDED_SYSTEM_INSTRUCTION_PREFIX = "System instruction from the runtime (not written by the user):";

function countLeadingSystemMessages(messages: readonly AnthropicProjectedMessage[]): number {
  const firstConversationIndex = messages.findIndex((message) => message.role !== "system");
  return firstConversationIndex < 0 ? messages.length : firstConversationIndex;
}

function followsUserTurn(placed: readonly AnthropicProjectedMessage[]): boolean {
  const previous = placed.at(-1);
  // A placed system message is itself anchored to a user turn.
  return previous?.role === "user" || previous?.role === "system";
}

function precedesAssistantTurnOrEnd(remaining: readonly AnthropicProjectedMessage[]): boolean {
  const next = remaining.find((message) => message.role !== "system");
  return next === undefined || next.role === "assistant";
}

/**
 * Live-verified rule, identical on every supported model: a mid-conversation
 * system message must follow a user turn and either end the conversation or
 * precede an assistant turn.
 */
function canPlaceSystemMessage(
  placed: readonly AnthropicProjectedMessage[], remaining: readonly AnthropicProjectedMessage[],
): boolean {
  return followsUserTurn(placed) && precedesAssistantTurnOrEnd(remaining);
}

/** Keep the instruction at its position, labelled, when the provider forbids a system turn there. */
function foldSystemMessageIntoUserTurn(message: AnthropicProjectedMessage): AnthropicProjectedMessage {
  const text = message.content.map((block) => (typeof block.text === "string" ? block.text : "")).join("\n");
  return { role: "user", content: [{ type: "text", text: `${FOLDED_SYSTEM_INSTRUCTION_PREFIX}\n${text}` }] };
}

export function layoutAnthropicSystemMessages(
  projected: readonly AnthropicProjectedMessage[],
  instructions: readonly string[] | undefined,
): AnthropicSystemLayout {
  const instructionText = (instructions ?? []).map((line) => line.trim()).filter(Boolean).join("\n");
  const leadingCount = countLeadingSystemMessages(projected);
  const system = [
    ...(instructionText ? [{ type: "text", text: instructionText }] : []),
    ...projected.slice(0, leadingCount).flatMap((message) => message.content),
  ];
  const conversation = projected.slice(leadingCount);
  const messages: AnthropicProjectedMessage[] = [];
  conversation.forEach((message, index) => {
    if (message.role !== "system") { messages.push(message); return; }
    const placeable = canPlaceSystemMessage(messages, conversation.slice(index + 1));
    messages.push(placeable ? message : foldSystemMessageIntoUserTurn(message));
  });
  if (messages.length === 0) throw new TypeError("anthropic_conversation_requires_non_system_message");
  return { system, messages };
}
