import type { AuthoredMemoryCandidates, MemoryCandidate } from "../contracts.js";
import { bindChatChange, chatChangeConflicts } from "./chat-change.js";
import type { ConversationMemoryAuthoringContext } from "./context.js";

export const MAX_CONVERSATION_MEMORY_CANDIDATES = 8;

// The shared decoder enforces this bound after local-provider generation.
export const conversationMemoryPostValidatedSchemaConstraints = Object.freeze([
  Object.freeze({
    keyword: "maxLength" as const,
    path: "/properties/memoryCandidates/items/properties/reason/maxLength",
  }),
]);

export const conversationMemoryCandidatesSchema = Object.freeze({
  type: "array", maxItems: MAX_CONVERSATION_MEMORY_CANDIDATES,
  description: "Optional assessed proposals for durable user knowledge; empty is normal.",
  items: Object.freeze({
    type: "object",
    properties: Object.freeze({
      content: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      target: { type: ["string", "null"], description: "Supplied mutable ref to update, or null for a new candidate." },
      score: { type: "integer", minimum: 0, maximum: 100 },
      reason: { type: "string", minLength: 1, maxLength: 1000 },
      reinforced: { type: "boolean" },
      explicitlyRequested: { type: "boolean", description: "True only when the user asks you to remember this fact for future conversations. A clearly stated fact or lasting preference alone is false." },
      sourceRef: { type: ["string", "null"], description: "Current user source ref for this explicit save, otherwise null." },
    }),
    required: ["content", "tags", "target", "score", "reason", "reinforced", "explicitlyRequested", "sourceRef"],
    additionalProperties: false,
  }),
});

/** Both root contracts use this decoder; provenance and exact versions stay server-owned. */
export function parseConversationMemoryCandidates(
  value: unknown,
  context?: ConversationMemoryAuthoringContext,
  change?: unknown,
): AuthoredMemoryCandidates {
  const memoryChange = Array.isArray(value) ? bindChatChange(change, context) : undefined;
  const conflicts = chatChangeConflicts(change, context);
  const candidates: MemoryCandidate[] = [];
  let rejectedExplicitSave = change != null && !memoryChange;
  for (const entry of Array.isArray(value) ? value : []) {
    if (candidates.length >= MAX_CONVERSATION_MEMORY_CANDIDATES) break;
    const candidate = parseConversationMemoryCandidate(entry, context);
    if (candidate === "rejected_explicit_save") rejectedExplicitSave = true;
    else if (candidate && !conflicts?.(candidate)) candidates.push(candidate);
  }
  // Keep side effects attached to this attempt. Discarded decisions cannot schedule a change.
  if (memoryChange) Object.assign(candidates, { memoryChange });
  if (rejectedExplicitSave) Object.assign(candidates, { rejectedExplicitSave: true });
  return Object.freeze(candidates);
}

function parseConversationMemoryCandidate(value: unknown, context: ConversationMemoryAuthoringContext | undefined): MemoryCandidate | "rejected_explicit_save" | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.content !== "string") return undefined;
  const tags = Array.isArray(record.tags) ? record.tags.filter((tag): tag is string => typeof tag === "string") : [];
  const candidate = { content: record.content, tags: Object.freeze(tags) };
  // Compatibility callers without a knowledge service cannot mint assessed evidence.
  if (!context) return Object.freeze(candidate);
  if (!hasConversationAssessment(record)) return undefined;
  // A stale quote or invalid explicit binding must never become an automatic proposal.
  if (record.explicitRequestQuote != null) return "rejected_explicit_save";
  const { explicitlyRequested, sourceRef } = record;
  if (explicitlyRequested === true) {
    if (!context.sources.some(source => source.ref === sourceRef)) return "rejected_explicit_save";
  } else if (explicitlyRequested !== false || sourceRef != null) {
    return undefined;
  }
  const target = typeof record.target === "string" ? context.targets.get(record.target) : undefined;
  if (record.target !== null && !target?.mutable) {
    return explicitlyRequested ? "rejected_explicit_save" : undefined;
  }
  return Object.freeze({ ...candidate, assessment: Object.freeze({
    score: record.score, reason: record.reason.trim(), reinforced: record.reinforced,
    ...(explicitlyRequested ? { explicitlyRequested: true } : {}),
    evidence: context.evidence, ...(target ? { target } : {}),
  }) });
}

function hasConversationAssessment(record: Record<string, unknown>): record is Record<string, unknown> & { score: number; reason: string; reinforced: boolean } {
  if (typeof record.score !== "number" || !Number.isInteger(record.score)) return false;
  if (record.score < 0 || record.score > 100) return false;
  if (typeof record.reason !== "string" || !record.reason.trim() || record.reason.length > 1000) return false;
  if (typeof record.reinforced !== "boolean") return false;
  return record.target === null || typeof record.target === "string";
}
