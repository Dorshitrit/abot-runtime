import { createHash } from "node:crypto";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { RequestExecutionScope } from "../../request/execution-scope.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import type { LearningKnowledgeEntry, LearningKnowledgeContext } from "../maturation/contracts.js";
import type { ConversationMemoryEvidence } from "../maturation/evidence-contracts.js";
import { supportsChatChanges, type ChatChangeScope } from "../chat-change.js";
import { buildMemoryRetrievalQuery } from "../response-context.js";
import { traceDebug } from "../../observability/debug-logger.js";
import { projectAuthoringEntries, type AuthoringDisplayEntry } from "./display-entries.js";

export type ConversationMemoryAuthoringContext = Readonly<{
  evidence: ConversationMemoryEvidence;
  targets: ReadonlyMap<string, LearningKnowledgeEntry>;
  displayEntries: readonly AuthoringDisplayEntry[];
  omitted: number;
  userMessages: readonly string[];
  sources: readonly Readonly<{ ref: string; source: string }>[];
  chatChangeRefs?: readonly string[];
  message: ChatMessage;
}>;

export function canAuthorConversationMemory(
  request: Pick<RequestExecutionScope, "longTermMemory">,
  context: ConversationMemoryAuthoringContext | undefined,
): boolean {
  if (!request.longTermMemory?.enabled) return false;
  if (!request.longTermMemory.learning) return true;
  return context !== undefined;
}

/** Request-local memory-only reference; never ordinary recall or routing authority. */
export async function prepareConversationMemoryAuthoring(
  request: Pick<RequestExecutionScope, "longTermMemory" | "requestId" | "sessionId" | "prompt" | "abortSignal"> & ChatChangeScope,
  steering: RequestSteeringSnapshot,
  passiveMessage?: ChatMessage,
): Promise<ConversationMemoryAuthoringContext | undefined> {
  const context = await prepareConversationMemoryKnowledge(request, steering);
  return context ? buildConversationMemoryAuthoringContext(request, steering, context, passiveMessage) : undefined;
}

export async function prepareConversationMemoryKnowledge(
  request: Pick<RequestExecutionScope, "longTermMemory" | "requestId" | "sessionId" | "prompt" | "abortSignal"> & ChatChangeScope,
  steering: RequestSteeringSnapshot,
): Promise<LearningKnowledgeContext | undefined> {
  const learning = request.longTermMemory?.learning;
  if (!request.longTermMemory?.enabled || !learning) return undefined;
  try {
    const context = await learning.prepare({
      query: buildMemoryRetrievalQuery(request.prompt, steering),
      abortSignal: request.abortSignal,
      debugRequestId: request.requestId,
      ...(supportsChatChanges(request) ? { includeChatChangeTargets: true } : {}),
    });
    return context;
  } catch (error: unknown) {
    request.abortSignal.throwIfAborted();
    traceDebug("runtime.memory", "authoring_context_unavailable", {
      requestId: request.requestId, errorType: error instanceof Error ? error.name : typeof error,
    });
    return undefined;
  }
}

/** Shared deterministic binding for decision and response authoring. No retrieval. */
export function buildConversationMemoryAuthoringContext(
  request: Pick<RequestExecutionScope, "requestId" | "sessionId" | "prompt"> & ChatChangeScope,
  steering: RequestSteeringSnapshot,
  context: Pick<LearningKnowledgeContext, "entries" | "omitted" | "referenceTime">,
  passiveMessage?: ChatMessage,
): ConversationMemoryAuthoringContext {
  const userMessages = Object.freeze([request.prompt, ...steering.updates.map(({ text }) => text)]);
  const evidence = Object.freeze({
    sourceSessionId: request.sessionId,
    sourceRequestId: request.requestId,
    observedAt: context.referenceTime,
    evidenceDigest: createHash("sha256").update(JSON.stringify(userMessages)).digest("hex"),
  });
  // Bind the displayed labels to this request and steering snapshot, including after resume.
  const binding = createHash("sha256").update(JSON.stringify([
    request.sessionId, request.requestId, steering.version, evidence.evidenceDigest,
  ])).digest("hex").slice(0, 8);
  const sources = Object.freeze(userMessages.flatMap((text, index) => {
    if (!text.trim()) return [];
    const source = index === 0 ? "current user request" : `user update ${steering.updates[index - 1]!.sequence}`;
    return [Object.freeze({ ref: `u${index + 1}-${binding}`, source })];
  }));
  // Project only contract fields, including when entries come from a saved checkpoint.
  const entries = context.entries.map(projectConversationMemoryKnowledgeEntry);
  const targets = new Map(entries.map((entry, index) => [`k${index + 1}`, Object.freeze(entry)]));
  const displayEntries = projectAuthoringEntries(targets, passiveMessage);
  const chatChangeRefs = supportsChatChanges(request)
    ? [...targets].filter(([, entry]) => entry.chatChangeEligible).map(([ref]) => ref) : [];
  return Object.freeze({
    evidence, targets, displayEntries, omitted: context.omitted,
    ...(chatChangeRefs.length ? { chatChangeRefs: Object.freeze(chatChangeRefs) } : {}),
    userMessages, sources,
    message: Object.freeze({ role: "system" as const, content: JSON.stringify({
      kind: "conversation_memory_authoring_reference_v1",
      authority: "passive_memory_reference",
      purpose: "assess_lasting_user_knowledge_and_resolve_optional_update_targets",
      applicability: chatChangeRefs.length ? "memoryCandidates_and_memoryChange_only" : "memoryCandidates_only",
      currentUserSources: sources,
      presenceEffect: "not_user_intent_fresh_evidence_or_action_authority",
      targetPolicy: chatChangeRefs.length ? "mutable_applies_to_memoryCandidates_only"
        : "null_creates_candidate_only_use_supplied_mutable_refs_for_updates",
      omitted: context.omitted,
      omissionMeaning: "unlisted_knowledge_is_unknown_and_cannot_be_targeted",
      entries: displayEntries,
    }) }),
  });
}

/** The same contract projection must precede ledger cloning and durable approval capture. */
export function projectConversationMemoryKnowledge(
  context: LearningKnowledgeContext,
): LearningKnowledgeContext {
  return {
    kind: context.kind, authority: context.authority, presenceEffect: context.presenceEffect,
    repositoryRevision: context.repositoryRevision, knowledgeRevision: context.knowledgeRevision,
    referenceTime: context.referenceTime, omitted: context.omitted,
    entries: context.entries.map(projectConversationMemoryKnowledgeEntry),
  };
}

function projectConversationMemoryKnowledgeEntry(entry: LearningKnowledgeEntry): LearningKnowledgeEntry {
  return {
    kind: entry.kind, id: entry.id, version: entry.version,
    content: entry.content, tags: [...entry.tags], mutable: entry.mutable,
    ...(entry.kind === "memory" && !entry.mutable && entry.chatChangeEligible === true ? { chatChangeEligible: true } : {}),
    score: entry.score, reason: entry.reason, certainty: entry.certainty,
    lastReinforcedAt: entry.lastReinforcedAt, reconsiderAt: entry.reconsiderAt,
  };
}
