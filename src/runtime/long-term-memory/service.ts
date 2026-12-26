import type {
  LongTermMemoryEmbeddingClient,
  LongTermMemoryRepository,
  LongTermMemoryService,
} from "./contracts.js";
import { processMemoryCandidates } from "./candidate-processing.js";
import { createLongTermMemorySaveQueue } from "./background-save-queue.js";
import { emitLongTermMemoryEvent, LONG_TERM_MEMORY_EVENTS } from "./events.js";
import { applyChatMemoryChange } from "./management/chat-change.js";
import { createLongTermMemoryManagement } from "./management/service.js";
import { retrieveLongTermMemories } from "./retrieval.js";
import { saveObservationMemoryBatch } from "./observation-persistence.js";
import { createLearningMemoryService } from "./maturation/service.js";
import { observeMemoryChanges } from "./change-notifications.js";
import { createMemoryRetentionLifecycle } from "./maturation/retention-lifecycle.js";

export function createLongTermMemoryService(options: {
  repository: LongTermMemoryRepository;
  enabled: boolean;
  emitClientEvents: boolean;
  embeddings?: LongTermMemoryEmbeddingClient;
  now?: () => Date;
  createId?: () => string;
  backgroundSaveTimeoutMs?: number;
}): LongTermMemoryService {
  const changes = observeMemoryChanges(options.repository);
  options = { ...options, repository: changes.repository };
  const embeddings = resolveEmbeddingClient(options);
  const retention = createMemoryRetentionLifecycle({ repository: options.repository,
    subscribeCommits: changes.subscribeCommits, ...(options.now ? { now: options.now } : {}) });
  const learning = embeddings ? createLearningMemoryService({ ...options, embeddings }) : undefined;
  const management = createLongTermMemoryManagement({
    repository: options.repository,
    enabled: options.enabled,
    ...(embeddings ? { embeddings } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.createId ? { createId: options.createId } : {}),
  });
  const processCandidates = async (
    input: Parameters<LongTermMemoryService["processCandidates"]>[0] & { onExplicitSaveFailure?(): void },
  ) => {
    if (!options.enabled || !learning) {
      return Object.freeze({
        available: false,
        proposedCount: input.candidates.length,
        acceptedCount: 0,
        rejectedCount: input.candidates.length,
        duplicateCount: 0,
        reason: "disabled",
      });
    }
    return processMemoryCandidates({
      repository: options.repository,
      learning,
      management,
      candidates: input.candidates,
      context: input.context,
      ...(input.onExplicitSaveFailure ? { onExplicitSaveFailure: input.onExplicitSaveFailure } : {}),
      ...(options.now ? { now: options.now } : {}),
    });
  };
  const backgroundSaves = createLongTermMemorySaveQueue({
    process: processCandidates,
    ...(embeddings ? {
      applyChange: (change, context) => applyChatMemoryChange({
        change, context, embeddings, repository: options.repository, now: options.now,
      }),
    } : {}),
    ...(options.backgroundSaveTimeoutMs !== undefined
      ? { timeoutMs: options.backgroundSaveTimeoutMs }
      : {}),
  });
  return Object.freeze({
    retention,
    subscribeChanges: changes.subscribe,
    enabled: options.enabled,
    ...(learning ? { learning } : {}),
    async observationBatchReceipt(batchId) {
      const snapshot = await options.repository.read();
      const learned = snapshot.learningReceipts?.find((receipt) => receipt.batchId === batchId);
      if (learned) return learned;
      return snapshot.observationReceipts?.find(
        (receipt) => receipt.batchId === batchId,
      );
    },
    async saveObservationBatch(input) {
      if (!options.enabled || !learning)
        throw new Error("long_term_memory_disabled");
      return saveObservationMemoryBatch({
        repository: options.repository,
        learning,
        input,
        ...(options.now ? { now: options.now } : {}),
      });
    },
    async retrieve(input) {
      if (!options.enabled || !embeddings) {
        return Object.freeze({
          available: false,
          records: Object.freeze([]),
          reason: "disabled",
        });
      }
      return retrieveLongTermMemories({
        repository: options.repository,
        embeddings,
        query: input.query,
        context: input.context,
        emitClientEvents: options.emitClientEvents,
      });
    },
    processCandidates,
    async getSessionMemoryReport(sessionId) {
      // Capture pending work first. A commit racing this read will always prompt a fresh read.
      const state = backgroundSaves.sessionState(sessionId);
      const records = await management.listSessionMemories(sessionId);
      const items = records.map(({ id, content, position, conversationWrite }) => ({
        id, text: content, position, requestId: conversationWrite.requestId, action: conversationWrite.action,
      }));
      return { ...state, items };
    },
    scheduleCandidates(input) {
      if (!options.enabled) return;
      backgroundSaves.enqueue({
        candidates: input.candidates,
        rejectedExplicitSave: input.rejectedExplicitSave,
        memoryChange: input.memoryChange,
        requestId: input.context.requestId,
        sessionId: input.context.sessionId,
      });
      if (input.candidates.length === 0) return;
      emitLongTermMemoryEvent({
        enabled: options.emitClientEvents,
        context: input.context,
        name: LONG_TERM_MEMORY_EVENTS.SAVE_QUEUED,
        details: { proposedCount: input.candidates.length },
      });
    },
    ...management,
  });
}

function resolveEmbeddingClient(
  options: Readonly<{
    enabled: boolean;
    embeddings?: LongTermMemoryEmbeddingClient;
  }>,
): LongTermMemoryEmbeddingClient | undefined {
  if (options.enabled && !options.embeddings) {
    throw new Error("long_term_memory_embedding_client_required");
  }
  return options.embeddings;
}
