import type { ConversationMemoryAuthoringContext } from "../../long-term-memory/conversation-authoring/context.js";
import { chatChangeFields } from "../../long-term-memory/conversation-authoring/chat-change.js";
import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import { conversationMemoryCandidatesSchema, conversationMemoryPostValidatedSchemaConstraints } from "../../long-term-memory/conversation-authoring/contract.js";

export function createRootAuthoredResponseFormat(
  maxResponseChars?: number,
  context?: ConversationMemoryAuthoringContext,
): ModelGatewayJsonSchemaFormat {
  const fields = chatChangeFields(context);
  const finalResponseSchema = Object.freeze({
    type: "string",
    minLength: 1,
    ...(maxResponseChars !== undefined ? { maxLength: maxResponseChars } : {}),
    description: "The complete user-facing response.",
  });
  return Object.freeze({
    type: "json_schema" as const,
    name: "root_authored_response",
    strict: true,
    postValidatedSchemaConstraints: Object.freeze([
      ...conversationMemoryPostValidatedSchemaConstraints,
      ...(maxResponseChars !== undefined
        ? [Object.freeze({ keyword: "maxLength" as const, path: "/properties/finalResponse/maxLength" })]
        : []),
    ]),
    schema: Object.freeze({
      type: "object",
      properties: Object.freeze({
        finalResponse: finalResponseSchema,
        memoryCandidates: conversationMemoryCandidatesSchema,
        ...fields,
      }),
      required: Object.freeze(["finalResponse", "memoryCandidates", ...Object.keys(fields)]),
      additionalProperties: false,
    }),
  });
}
