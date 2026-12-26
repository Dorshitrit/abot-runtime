import { canChangeChatMemory, type ChatMemoryChange } from "../chat-change.js";
import type {
  ConversationMemoryWrite,
  LongTermMemoryEmbeddingClient,
  LongTermMemoryRecord,
  LongTermMemoryRepository,
  LongTermMemoryRepositorySnapshot,
  LongTermMemoryRequestContext,
} from "../contracts.js";
import { CONVERSATION_WRITE_OWNER } from "../conversation-write.js";
import { isConversationIdentifier } from "../maturation/conversation-evidence.js";
import type { LearningCandidateRecord } from "../maturation/contracts.js";
import { normalizeMemoryCandidate, normalizeMemoryText } from "../policies/normalization.js";
import { isLongTermMemoryManagementError, LongTermMemoryManagementError } from "./errors.js";
import { deleteManagedMemory, updateManagedMemory } from "./mutations.js";
import { findExactMemoryDuplicate, normalizeMemoryId } from "./validation.js";

type ChatChangeInput = Readonly<{
  repository: LongTermMemoryRepository;
  embeddings: LongTermMemoryEmbeddingClient;
  now?: () => Date;
  change: ChatMemoryChange;
  context: LongTermMemoryRequestContext;
}>;

type ValidatedChange = ChatMemoryChange & (
  | Readonly<{ action: "update"; content: string }>
  | Readonly<{ action: "delete"; content?: undefined }>
);

function assertChatChangeRequest(change: ChatMemoryChange, context: LongTermMemoryRequestContext): asserts change is ValidatedChange {
  context.abortSignal.throwIfAborted();
  const invalid = new LongTermMemoryManagementError("long_term_memory_management_input_invalid");
  if (change.toolPermissionMode !== "full_plus") throw invalid;
  if (!isConversationIdentifier(change.sessionId) || change.sessionId !== context.sessionId) throw invalid;
  if (!isConversationIdentifier(change.requestId) || change.requestId !== context.requestId) throw invalid;
  if (normalizeMemoryId(change.id) !== change.id) throw invalid;
  if (typeof change.expectedUpdatedAt !== "string" || !Number.isFinite(Date.parse(change.expectedUpdatedAt))) throw invalid;
  if (typeof change.previousContent !== "string" || !change.previousContent.trim()) throw invalid;
  if (change.action === "delete" && change.content === undefined) return;
  if (change.action !== "update" || typeof change.content !== "string" || !change.content.trim()) throw invalid;
  const replacement = normalizeMemoryCandidate({ content: change.content, tags: [] });
  if (replacement?.content === change.previousContent) throw invalid;
}

function requireChatTarget(snapshot: LongTermMemoryRepositorySnapshot, change: ChatMemoryChange): LongTermMemoryRecord {
  const targets = snapshot.records.filter(record => record.id === change.id);
  const [target] = targets;
  if (!target) throw new LongTermMemoryManagementError("long_term_memory_management_not_found");
  if (targets.length !== 1) throw new LongTermMemoryManagementError("long_term_memory_management_conflict");
  if (!canChangeChatMemory(target) || target.updatedAt !== change.expectedUpdatedAt ||
      target.content !== change.previousContent) {
    throw new LongTermMemoryManagementError("long_term_memory_management_conflict");
  }
  return target;
}

function sameChatWriter(previous: ConversationMemoryWrite, current: ConversationMemoryWrite): boolean {
  return previous.sessionId === current.sessionId && previous.requestId === current.requestId &&
    previous.action === current.action;
}

function isSupersededByChange(candidate: LearningCandidateRecord, id: string, superseded: ReadonlySet<string>): boolean {
  if (candidate.replacement) return candidate.replacement.id === id;
  return superseded.has(normalizeMemoryText(candidate.content));
}

/** Reuse managed writes and their vector handling, applying the additional checks inside the same commit. */
async function bindChatChangeRepository(input: ChatChangeInput): Promise<LongTermMemoryRepository> {
  const { repository, change, context } = input;
  const snapshot = await repository.read();
  assertChatChangeRequest(change, context);
  const initial = requireChatTarget(snapshot, change);
  if (change.content && findExactMemoryDuplicate(snapshot.records, change.content, change.id))
    throw new LongTermMemoryManagementError("long_term_memory_management_duplicate");
  const superseded = new Set([normalizeMemoryText(initial.content)]);
  if (change.content) superseded.add(normalizeMemoryText(change.content));
  return {
    read: async () => snapshot,
    update: mutate => repository.update(current => {
      assertChatChangeRequest(change, context);
      const target = requireChatTarget(current, change);
      if (!sameChatWriter(initial.conversationWrite!, target.conversationWrite!))
        throw new LongTermMemoryManagementError("long_term_memory_management_conflict");
      const next = mutate(current);
      // Match linked proposals by identity before considering text. Another record may have a similar pending edit.
      const candidates = current.learningCandidates;
      if (!candidates?.length) return next;
      return { ...next, learningCandidates: candidates.filter(item => !isSupersededByChange(item, target.id, superseded)) };
    }),
  };
}

async function deleteBoundChatMemory(repository: LongTermMemoryRepository, id: string): Promise<"deleted"> {
  const result = await deleteManagedMemory(repository, { id });
  if (!result.deleted) throw new LongTermMemoryManagementError("long_term_memory_management_not_found");
  return "deleted";
}

export async function applyChatMemoryChange(input: ChatChangeInput): Promise<"updated" | "deleted"> {
  const { context, embeddings, now } = input;
  const change = Object.freeze({ ...input.change });
  try {
    assertChatChangeRequest(change, context);
    const repository = await bindChatChangeRepository({ ...input, change });
    if (change.action === "delete") return await deleteBoundChatMemory(repository, change.id);
    const { id, expectedUpdatedAt, requestId, sessionId } = change;
    const result = await updateManagedMemory({
      repository, embeddings, now,
      input: {
        id, expectedUpdatedAt, content: change.content, tags: [],
        context: { abortSignal: context.abortSignal, debugRequestId: requestId,
          [CONVERSATION_WRITE_OWNER]: { sessionId, requestId } },
      },
    });
    if (!result.updated) throw new LongTermMemoryManagementError("long_term_memory_management_conflict");
    return "updated";
  } catch (error) {
    context.abortSignal.throwIfAborted();
    if (isLongTermMemoryManagementError(error)) throw error;
    throw new LongTermMemoryManagementError("long_term_memory_unavailable");
  }
}
