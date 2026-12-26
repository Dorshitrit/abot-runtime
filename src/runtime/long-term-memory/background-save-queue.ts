import type { ChatMemoryChange } from "./chat-change.js";
import type {
  LongTermMemoryRequestContext,
  MemoryCandidate,
  MemoryCandidateProcessingResult,
} from "./contracts.js";
import { classifyMemoryFailure } from "./diagnostics.js";
import { traceDebug } from "../observability/debug-logger.js";

const DEFAULT_BACKGROUND_SAVE_TIMEOUT_MS = 60_000;
// Only the current records are durable. Keep short-lived outcome notices without any candidate text.
const MAX_NOTICES = 128;

type SaveOwner = Pick<BackgroundMemorySave, "sessionId" | "requestId">;

export type BackgroundMemorySave = Readonly<{
  candidates: readonly MemoryCandidate[];
  rejectedExplicitSave?: true;
  memoryChange?: ChatMemoryChange;
  requestId: string;
  sessionId: string;
}>;

export type LongTermMemorySaveQueue = Readonly<{
  enqueue(save: BackgroundMemorySave): void;
  sessionState(sessionId: string): { pendingRequestIds: string[]; failedRequestIds: string[]; deletedRequestIds?: string[] };
  drain(): Promise<void>;
}>;

export function createLongTermMemorySaveQueue(params: {
  process(
    input: Readonly<{
      candidates: readonly MemoryCandidate[];
      context: LongTermMemoryRequestContext;
      onExplicitSaveFailure(): void;
    }>,
  ): Promise<MemoryCandidateProcessingResult>;
  applyChange?(change: ChatMemoryChange, context: LongTermMemoryRequestContext): Promise<"updated" | "deleted">;
  timeoutMs?: number;
}): LongTermMemorySaveQueue {
  const timeoutMs = resolveTimeout(params.timeoutMs);
  let pending: Promise<void> = Promise.resolve();
  const inFlight = new Set<SaveOwner>();
  const failures: SaveOwner[] = [];

  const deletions: SaveOwner[] = [];

  function record(notices: SaveOwner[], owner: SaveOwner) {
    notices.push(owner);
    if (notices.length > MAX_NOTICES) notices.shift();
  }

  return Object.freeze({
    enqueue(save) {
      const owner = { sessionId: save.sessionId, requestId: save.requestId };
      let failed = save.rejectedExplicitSave === true;
      if (!save.candidates.length && !save.memoryChange) {
        if (failed) record(failures, owner);
        return;
      }
      const detached = detachSave(save);
      inFlight.add(owner);
      pending = pending.then(async () => {
        try {
          await runSave(params, detached, timeoutMs, () => { failed = true; }, () => record(deletions, owner));
        } finally {
          if (failed) record(failures, owner);
          inFlight.delete(owner);
        }
      });
    },
    sessionState(sessionId) {
      const ids = (owners: SaveOwner[]) => owners.filter(owner => owner.sessionId === sessionId).map(owner => owner.requestId);
      const deletedRequestIds = ids(deletions);
      return { pendingRequestIds: ids([...inFlight]), failedRequestIds: ids(failures),
        ...(deletedRequestIds.length ? { deletedRequestIds } : {}) };
    },
    drain: () => pending,
  });
}

async function runSave(
  handlers: Parameters<typeof createLongTermMemorySaveQueue>[0],
  save: BackgroundMemorySave,
  timeoutMs: number,
  onExplicitSaveFailure: () => void,
  onDeleted: () => void,
): Promise<void> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      const error = new Error("long_term_memory_background_save_timeout");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });

  try {
    const context = { requestId: save.requestId, sessionId: save.sessionId, abortSignal: controller.signal };
    if (save.memoryChange) {
      try {
        if (!handlers.applyChange) throw new Error("long_term_memory_change_unavailable");
        const outcome = await Promise.race([handlers.applyChange(save.memoryChange, context), deadline]);
        if (outcome === "deleted") onDeleted();
      } catch (error) {
        onExplicitSaveFailure();
        traceDebug("runtime.long_term_memory", "change.background_failed", {
          requestId: save.requestId, reason: classifyMemoryFailure(error),
        });
      }
    }
    if (!save.candidates.length || controller.signal.aborted) return;
    await Promise.race([handlers.process({ candidates: save.candidates, onExplicitSaveFailure, context }), deadline]);
  } catch (error) {
    traceDebug("runtime.long_term_memory", "save.background_failed", {
      requestId: save.requestId,
      reason: classifyMemoryFailure(error),
      candidateCount: save.candidates.length,
    });
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function detachSave(save: BackgroundMemorySave): BackgroundMemorySave {
  return Object.freeze({
    ...(save.memoryChange ? { memoryChange: Object.freeze({ ...save.memoryChange }) } : {}),
    candidates: Object.freeze(
      save.candidates.map((candidate) =>
        Object.freeze({
          content: candidate.content,
          tags: Object.freeze([...candidate.tags]),
          ...(candidate.assessment ? { assessment: structuredClone(candidate.assessment) } : {}),
        }),
      ),
    ),
    requestId: save.requestId,
    sessionId: save.sessionId,
  });
}

function resolveTimeout(configured: number | undefined): number {
  if (
    configured !== undefined &&
    (!Number.isSafeInteger(configured) || configured <= 0)
  ) {
    throw new TypeError("long_term_memory_background_save_timeout_invalid");
  }
  return configured ?? DEFAULT_BACKGROUND_SAVE_TIMEOUT_MS;
}
