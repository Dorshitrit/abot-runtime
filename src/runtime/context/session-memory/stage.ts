import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ModelStepCompactionStage } from "../../model/context-compaction-contracts.js";
import { withModelAbortSignal } from "../../model/scoped-model-abort.js";
import type { BoundRequestModelInvocationContext } from "../../request/contracts.js";
import type {
  RequestSessionMemory,
  SessionMemoryRequestProjection,
} from "./contracts.js";
import { replaceSessionMemoryProjection } from "./message-replacement.js";

/** The same prepared history stage is consumed by automatic admission and explicit commands. */
export function createSessionHistoryCompactionStage(
  request: BoundRequestModelInvocationContext,
  sessionId: string,
  memory: RequestSessionMemory,
  current: SessionMemoryRequestProjection = memory.project(),
  mode: "explicit" | "automatic" = "explicit",
): ModelStepCompactionStage {
  const scopeId = `session:${sessionId}:history`;
  const recent = mode === "automatic" ? current.recent : undefined;
  return Object.freeze({
    compactionScope: "session_history" as const,
    scopeId,
    ...(recent && current.compactableTurnCount ? { nextStepReserveTokens: 0 } : {}),
    async prepare(messages: readonly ChatMessage[], context) {
      let includeRecent = !!recent && !current.compactableTurnCount;
      if (recent && current.compactableTurnCount && context?.measureCheckpointBudget) {
        const withoutPrefix = (historyMessages: SessionMemoryRequestProjection["historyMessages"]) =>
          replaceSessionMemoryProjection({
            messages, current, next: { ...current, priorConversationMessages: [], historyMessages },
          });
        // Prefer a raw suffix. If it cannot fit even without the older prefix,
        // include it in this same fold only when doing so actually frees space.
        const kept = await context.measureCheckpointBudget(withoutPrefix(current.historyMessages.slice(-recent.messages)));
        if (kept.fixedInputTokens >= kept.availableInputTokens) {
          const removed = await context.measureCheckpointBudget(withoutPrefix([]));
          includeRecent = removed.fixedInputTokens < kept.fixedInputTokens;
        }
      }
      const prepared = await memory.prepare(
        withModelAbortSignal(request, context?.abortSignal),
        context?.onProgress,
        includeRecent,
      );
      return Object.freeze({
        kind: "prepared" as const,
        preparation: Object.freeze({
          messages: replaceSessionMemoryProjection({
            messages,
            current,
            next: prepared.projection,
          }),
          commit: prepared.commit,
          scopeId,
          sourceRevision: prepared.checkpoint.sourceRevision,
          coveredSourceCount: prepared.coveredTurnCount,
          hasExhaustedCompactionSources:
            !prepared.projection.compactableTurnCount && !(recent && prepared.projection.recent),
        }),
      });
    },
  });
}
