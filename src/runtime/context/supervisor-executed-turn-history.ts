import { projectExecutedTurnHistoryContent } from "../../sessions/memory/turn-execution-receipt.js";
import type { RequestHistoryMessage } from "./request-context-contracts.js";
import type { RequestSessionMemory, SessionMemoryRequestProjection } from "./session-memory/contracts.js";
import { projectRootSessionMemory, type RootSessionMemoryProjection } from "./session-memory/root-projection.js";

/**
 * Supervisor decision view of request history: a reply that followed capability
 * execution is shown with its receipt. Response authoring and other roles keep
 * the original text, so earlier replies read as replies there.
 */
export function projectSupervisorExecutedTurnHistory(
  historyMessages: readonly RequestHistoryMessage[],
): readonly RequestHistoryMessage[] {
  return Object.freeze(historyMessages.map(projectSupervisorHistoryMessage));
}

export function projectSupervisorDecisionSessionMemory(
  request: Parameters<typeof projectRootSessionMemory>[0],
): RootSessionMemoryProjection {
  const session = projectRootSessionMemory(request);
  return Object.freeze({ ...session, historyMessages: projectSupervisorExecutedTurnHistory(session.historyMessages) });
}

/** Compaction replaces the projected history by exact match, so it must project the same decision view. */
export function withSupervisorDecisionHistory(memory: RequestSessionMemory | undefined): RequestSessionMemory | undefined {
  if (!memory) return undefined;
  return Object.freeze({
    ...(memory.snapshot ? { snapshot: () => memory.snapshot!() } : {}),
    project: () => projectDecisionHistory(memory.project()),
    async prepare(...args: Parameters<RequestSessionMemory["prepare"]>) {
      const prepared = await memory.prepare(...args);
      return Object.freeze({ ...prepared, projection: projectDecisionHistory(prepared.projection) });
    },
  });
}

function projectDecisionHistory(projection: SessionMemoryRequestProjection): SessionMemoryRequestProjection {
  return Object.freeze({ ...projection, historyMessages: projectSupervisorExecutedTurnHistory(projection.historyMessages) });
}

function projectSupervisorHistoryMessage(message: RequestHistoryMessage): RequestHistoryMessage {
  if (!message.executionReceipt) return message;
  const { executionReceipt: _receipt, ...original } = message;
  return Object.freeze({ ...original, content: projectExecutedTurnHistoryContent(message) });
}
