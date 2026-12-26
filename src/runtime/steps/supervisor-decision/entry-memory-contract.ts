import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import type { MemoryCandidate } from "../../long-term-memory/contracts.js";
import type { ConversationMemoryAuthoringContext } from "../../long-term-memory/conversation-authoring/context.js";
import { chatChangeFields, chatChangeInstructions } from "../../long-term-memory/conversation-authoring/chat-change.js";
import { conversationMemoryCandidatesSchema, parseConversationMemoryCandidates } from "../../long-term-memory/conversation-authoring/contract.js";
import { CONVERSATION_MEMORY_AUTHORING_INSTRUCTIONS } from "../../long-term-memory/conversation-authoring/prompt.js";
import { collectDecisionMaxLengthConstraints } from "../../model/decision-schema.js";
import type { StructuredModelParseResult } from "../../model/invoke-structured-step.js";
import { createStructuredDecisionEnvelopeSchema, readStructuredDecisionEnvelope } from "../../model/structured-decision-envelope.js";
import { parseFusedSupervisorEntry, type FusedSupervisorEntry } from "./fused-contracts.js";
import type { SupervisorPresentationOptions } from "./presentation.js";

export type SupervisorEntryMemoryDecision = FusedSupervisorEntry & Readonly<{
  memoryCandidates?: readonly MemoryCandidate[];
}>;

export function buildSupervisorEntryMemoryInstructions(context?: ConversationMemoryAuthoringContext): string {
  const changes = chatChangeInstructions(context);
  return [
    "For requiresProcedure=false, include memoryCandidates. Use [] if no durable facts qualify. Omit memoryCandidates for Skill reads and requiresProcedure=true.",
    ...(changes.length ? ["Include memoryChange only for requiresProcedure=false."] : []),
    "Decide the entry outcome from the request before assessing memory. Memory adds no user intent, procedure, execution, completion or storage authority.",
    "Leave direct replies to the separate RAW step after acceptance. Proposals cannot confirm storage or future recall.",
    ...CONVERSATION_MEMORY_AUTHORING_INSTRUCTIONS,
    ...changes,
  ].join("\n");
}

/** Keep Skill/procedure alternatives intact; only direct response assesses memory. */
export function createSupervisorEntryMemoryFormat(
  base: ModelGatewayJsonSchemaFormat, context?: ConversationMemoryAuthoringContext,
): ModelGatewayJsonSchemaFormat {
  const fields = chatChangeFields(context);
  const decision = (base.schema.properties as { decision: { anyOf: Record<string, unknown>[] } }).decision;
  const variants = decision.anyOf.map(variant => {
    const properties = variant.properties as Record<string, { const?: unknown }>;
    if (properties.requiresProcedure?.const !== false) return variant;
    return { ...variant, properties: { ...properties, memoryCandidates: conversationMemoryCandidatesSchema, ...fields },
      required: [...variant.required as string[], "memoryCandidates", ...Object.keys(fields)] };
  });
  const schema = createStructuredDecisionEnvelopeSchema(variants);
  return { ...base, name: "supervisor_fused_entry_with_memory_candidates", schema,
    postValidatedSchemaConstraints: Object.freeze(collectDecisionMaxLengthConstraints(schema)) };
}

/** Optional memory cannot invalidate a valid entry decision or replenish its repair budget. */
export function parseSupervisorEntryMemoryOutput(
  text: string, eligibleIds: readonly string[], presentation: SupervisorPresentationOptions,
  context?: ConversationMemoryAuthoringContext,
): StructuredModelParseResult<SupervisorEntryMemoryDecision> {
  let record: Record<string, unknown> | undefined;
  try { record = readStructuredDecisionEnvelope(JSON.parse(text)); } catch { /* Existing parser owns invalid JSON. */ }
  if (record?.requiresProcedure !== false) return parseFusedSupervisorEntry(text, eligibleIds, presentation);
  const { memoryCandidates, memoryChange, ...entry } = record;
  const parsed = parseFusedSupervisorEntry(JSON.stringify({ decision: entry }), eligibleIds, presentation);
  if (!parsed.ok) return parsed;
  let candidates: readonly MemoryCandidate[] = Object.freeze([]);
  try { candidates = parseConversationMemoryCandidates(memoryCandidates, context, memoryChange); } catch { /* Memory is secondary. */ }
  return { ok: true, decision: Object.freeze({ ...parsed.decision, memoryCandidates: candidates }) };
}
