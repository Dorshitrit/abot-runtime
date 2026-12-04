import {
  isAssistantToolCallMessage,
  isTextChatMessage,
  isToolResultMessage,
  validateModelGatewayMessages,
} from "../../protocol/message-contract.js";
import type { ChatTextMessage, ModelGatewayRequest } from "../../types.js";
import {
  anthropicImageBlocks,
  anthropicToolCallRecordBlocks,
  anthropicToolResultRecordBlocks,
  type AnthropicContentBlock,
} from "./tool-history.js";

export type AnthropicProjectedMessage = {
  role: "system" | "user" | "assistant";
  content: AnthropicContentBlock[];
};

function resolveCanonicalInput(request: ModelGatewayRequest): readonly unknown[] {
  if (Array.isArray(request.messages) && request.messages.length > 0) return request.messages;
  return [{ role: "user", content: request.prompt ?? request.text ?? "" }];
}

function projectTextMessage(message: ChatTextMessage): AnthropicProjectedMessage | undefined {
  const hasAttachments = (message.attachments?.length ?? 0) > 0;
  if (message.role === "system" && hasAttachments) throw new TypeError("anthropic_system_message_attachments_unsupported");
  const content = [
    ...(message.content ? [{ type: "text", text: message.content }] : []),
    ...anthropicImageBlocks(message.attachments),
  ];
  // The provider rejects empty turns; an empty user turn stays visible as a caller fault.
  const isOmittableEmptyTurn = content.length === 0 && message.role !== "user";
  if (isOmittableEmptyTurn) return undefined;
  return { role: message.role, content: content.length > 0 ? content : [{ type: "text", text: "" }] };
}

export type AnthropicMessageProjection = Readonly<{
  messages: AnthropicProjectedMessage[];
  /** Last block of the canonical message that ends the cacheable prefix, when it was projected. */
  cacheBoundaryBlock?: AnthropicContentBlock;
}>;

/** Canonical messages to role-tagged content blocks; system placement is decided separately. */
export function projectAnthropicMessages(
  request: ModelGatewayRequest,
  cacheBoundaryBeforeIndex?: number,
): AnthropicMessageProjection {
  validateModelGatewayMessages(request.messages);
  const projected: AnthropicProjectedMessage[] = [];
  let cacheBoundaryBlock: AnthropicContentBlock | undefined;
  resolveCanonicalInput(request).forEach((message, index) => {
    const blocks = projectCanonicalMessage(message, projected);
    const endsCacheablePrefix = cacheBoundaryBeforeIndex !== undefined && index === cacheBoundaryBeforeIndex - 1;
    if (endsCacheablePrefix) cacheBoundaryBlock = blocks.at(-1);
  });
  return { messages: projected, ...(cacheBoundaryBlock ? { cacheBoundaryBlock } : {}) };
}

/** Runtime history is passive evidence, so its records travel in a user turn like other runtime data. */
function pushHistoryRecordTurn(
  projected: AnthropicProjectedMessage[], content: AnthropicContentBlock[],
): readonly AnthropicContentBlock[] {
  projected.push({ role: "user", content });
  return content;
}

/** Appends one canonical message and returns the blocks it contributed. */
function projectCanonicalMessage(
  message: unknown,
  projected: AnthropicProjectedMessage[],
): readonly AnthropicContentBlock[] {
  if (isToolResultMessage(message)) return pushHistoryRecordTurn(projected, anthropicToolResultRecordBlocks(message));
  if (isAssistantToolCallMessage(message)) return pushHistoryRecordTurn(projected, anthropicToolCallRecordBlocks(message));
  if (!isTextChatMessage(message)) throw new TypeError("anthropic_message_invalid");
  const text = projectTextMessage(message);
  if (!text) return [];
  projected.push(text);
  return text.content;
}
