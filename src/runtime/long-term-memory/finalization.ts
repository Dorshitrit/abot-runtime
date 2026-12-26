import type {
  LongTermMemoryService,
  AuthoredMemoryCandidates,
} from "./contracts.js";
import { supportsChatChanges, type ChatChangeScope } from "./chat-change.js";
import { classifyMemoryFailure } from "./diagnostics.js";
import { traceDebug } from "../observability/debug-logger.js";

function hasAuthoredMemory(candidates: AuthoredMemoryCandidates): boolean {
  return candidates.length > 0 || !!candidates.rejectedExplicitSave || !!candidates.memoryChange;
}

/** Recheck the actual request at acceptance, independently of the earlier authoring snapshot. */
export function finalResponseMemory(
  request: ChatChangeScope & { requestId: string; sessionId: string },
  candidates: AuthoredMemoryCandidates,
): { memoryCandidates?: AuthoredMemoryCandidates } {
  if (!hasAuthoredMemory(candidates)) return {};
  const change = candidates.memoryChange;
  if (!change) return { memoryCandidates: candidates };
  if (supportsChatChanges(request) && change.requestId === request.requestId && change.sessionId === request.sessionId)
    return { memoryCandidates: candidates };
  return { memoryCandidates: Object.freeze(Object.assign(candidates.slice(), { rejectedExplicitSave: true as const })) };
}

export function scheduleFinalResponseMemory(params: {
  service?: LongTermMemoryService;
  candidates?: AuthoredMemoryCandidates;
  requestId: string;
  sessionId: string;
  onEvent?: (name: string, extra?: Record<string, unknown>) => void;
}): void {
  const { candidates } = params;
  if (!params.service?.enabled || !candidates || !hasAuthoredMemory(candidates)) return;
  try {
    // Array metadata is local. Send notices and the bound change separately over the JSON owner boundary.
    params.service.scheduleCandidates({
      candidates: candidates.slice(),
      ...(candidates.memoryChange ? { memoryChange: candidates.memoryChange } : {}),
      ...(candidates.rejectedExplicitSave ? { rejectedExplicitSave: true } : {}),
      context: {
        requestId: params.requestId,
        sessionId: params.sessionId,
        ...(params.onEvent ? { onEvent: params.onEvent } : {}),
      },
    });
  } catch (error) {
    traceDebug("runtime.long_term_memory", "save.scheduling_isolated", {
      requestId: params.requestId,
      reason: classifyMemoryFailure(error),
      candidateCount: candidates.length,
    });
  }
}
