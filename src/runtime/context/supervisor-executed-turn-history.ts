import { projectExecutedTurnHistoryContent } from "../../sessions/memory/turn-execution-receipt.js";
import { projectVisibleSupervisorHistoryContent } from "./session-memory/visible-execution-history.js";
import type { RequestHistoryMessage } from "./request-context-contracts.js";
import type { RequestSessionMemory, SessionMemoryRequestProjection } from "./session-memory/contracts.js";
import { projectRootSessionMemory, type RootSessionMemoryProjection } from "./session-memory/root-projection.js";

/** Enrich only Supervisor decisions. Keep the shared conversation plain for other roles. */
export function projectSupervisorExecutedTurnHistory(
  historyMessages: readonly RequestHistoryMessage[],
  memory?: RequestSessionMemory,
): readonly RequestHistoryMessage[] {
  if (!historyMessages.some(message => message.executionReceipt)) return historyMessages;
  const snapshot = memory?.snapshot?.();
  const covered = new Set(snapshot?.checkpoint?.coveredMessages.map(ref => ref.messageId));
  const sources = new Map(snapshot?.source.scope === undefined
    ? snapshot?.source.historyMessages.filter(message =>
        message.role === "assistant" && message.observationContent && !covered.has(message.id))
      .map(message => [message.id, message] as const)
    : []);
  return Object.freeze(historyMessages.map(message => {
    if (!message.executionReceipt) return message;
    const { executionReceipt: _receipt, ...original } = message;
    const source = sources.get(message.id);
    const enriched = source && message.role === "assistant" && source.requestId === message.requestId &&
      source.content === message.content ? projectVisibleSupervisorHistoryContent(source) : message.content;
    const content = enriched === message.content ? projectExecutedTurnHistoryContent(message) : enriched;
    return Object.freeze({ ...original, content });
  }));
}

export function projectSupervisorDecisionSessionMemory(
  request: Parameters<typeof projectRootSessionMemory>[0],
): RootSessionMemoryProjection {
  const session = projectRootSessionMemory(request);
  return Object.freeze({ ...session, historyMessages: projectSupervisorExecutedTurnHistory(session.historyMessages, request.sessionMemory) });
}

/** Compaction replaces the projected history by exact match, so it must project the same decision view. */
export function withSupervisorDecisionHistory(memory: RequestSessionMemory | undefined): RequestSessionMemory | undefined {
  if (!memory) return undefined;
  return Object.freeze({
    ...(memory.snapshot ? { snapshot: () => memory.snapshot!() } : {}),
    project: () => projectDecisionHistory(memory.project(), memory),
    async prepare(...args: Parameters<RequestSessionMemory["prepare"]>) {
      const prepared = await memory.prepare(...args);
      return Object.freeze({ ...prepared, projection: projectDecisionHistory(prepared.projection, memory) });
    },
  });
}

function projectDecisionHistory(
  projection: SessionMemoryRequestProjection,
  memory: RequestSessionMemory,
): SessionMemoryRequestProjection {
  return Object.freeze({
    ...projection,
    historyMessages: projectSupervisorExecutedTurnHistory(projection.historyMessages, memory),
  });
}
