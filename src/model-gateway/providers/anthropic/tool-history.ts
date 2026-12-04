import type {
  ChatAssistantToolCallMessage,
  ChatToolResultMessage,
  ModelGatewayAttachment,
  ModelGatewayToolCall,
} from "../../types.js";

export type AnthropicContentBlock = Record<string, unknown>;

export function anthropicImageBlocks(
  attachments: readonly ModelGatewayAttachment[] | undefined,
): AnthropicContentBlock[] {
  return (attachments ?? []).map((attachment) => {
    if (attachment.kind !== "image" || !attachment.data) throw new Error("model_gateway_image_data_unavailable");
    return { type: "image", source: { type: "base64", media_type: attachment.mimeType, data: attachment.data } };
  });
}

function callRecordText(call: ModelGatewayToolCall): string {
  const header = "Runtime history record: an action that already ran. It is not a tool you can call. "
    + `Tool: ${call.name}. Call: ${call.callId}. Arguments:`;
  // The message contract already guarantees a JSON object string; it travels verbatim.
  return `${header}\n${call.arguments}`;
}

function resultRecordText(message: ChatToolResultMessage): string {
  const header = `Runtime history record: the result of call ${message.toolCallId} (${message.toolName}):`;
  return message.content ? `${header}\n${message.content}` : header;
}

/**
 * History only: these calls already ran and their tools are not declared. A
 * native tool_use block would show the model a tool it could call again, and
 * here the model's own output is a free-choice tool call, so each call travels
 * as a text record instead.
 */
export function anthropicToolCallRecordBlocks(message: ChatAssistantToolCallMessage): AnthropicContentBlock[] {
  return message.toolCalls.map((call) => ({ type: "text", text: callRecordText(call) }));
}

/** The call id in the record binds the result to its call; image evidence follows the text. */
export function anthropicToolResultRecordBlocks(message: ChatToolResultMessage): AnthropicContentBlock[] {
  return [{ type: "text", text: resultRecordText(message) }, ...anthropicImageBlocks(message.attachments)];
}
