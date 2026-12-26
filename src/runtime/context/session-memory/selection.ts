import type { ChatMessage } from "../../../model-gateway/types.js";
import type { SessionMemoryCheckpoint } from "../../../sessions/memory/contracts.js";
import type { SessionMessage } from "../../../sessions/types.js";
import { isExecutionSessionMemoryScope } from "../../../sessions/memory/checkpoint-scope.js";
import { projectVisibleExecutionHistoryContent } from "./visible-execution-history.js";
import { readTurnExecutionReceipt } from "../../../sessions/memory/turn-execution-receipt.js";
import type { SessionMemoryScope } from "../../../sessions/memory/contracts.js";
import { isAssistantInitiativeMessage } from "../../../sessions/assistant-initiative.js";
import {
  resolveCoveredTurnCount,
  type SessionMemorySourceSnapshot,
} from "../../../sessions/memory/source.js";
import type { RequestHistoryMessage } from "../request-context-contracts.js";
import {
  SESSION_MEMORY_PROTECTED_TURN_COUNT,
  type SessionMemoryRequestProjection,
} from "./contracts.js";
import { buildSessionMemoryCheckpointMessage } from "./projection.js";

export function selectSessionMemoryProjection(params: {
  sessionId: string;
  source: SessionMemorySourceSnapshot;
  checkpoint?: SessionMemoryCheckpoint;
}): SessionMemoryRequestProjection {
  const coveredTurnCount = resolveCoveredTurnCount(
    params.source,
    params.checkpoint,
  );
  if (coveredTurnCount === undefined) {
    throw new Error("session_memory_checkpoint_coverage_invalid");
  }
  const uncoveredTurns = params.source.turns.slice(coveredTurnCount);
  const uncoveredMessageIds = new Set(uncoveredTurns.flatMap(({ userMessages, assistant }) =>
    [...userMessages, assistant].map(({ id }) => id)));
  const historyMessages = params.source.historyMessages.filter(function retainsOriginalHistoryMessage(message) {
    return uncoveredMessageIds.has(message.id);
  });
  const protectedTurnCount = isExecutionSessionMemoryScope(params.source.scope)
    ? 0 : SESSION_MEMORY_PROTECTED_TURN_COUNT;
  const compactableTurnCount = Math.max(
    0,
    uncoveredTurns.length - protectedTurnCount,
  );
  const priorConversationMessages: readonly ChatMessage[] = params.checkpoint
    ? Object.freeze([
        buildSessionMemoryCheckpointMessage(
          params.sessionId,
          params.checkpoint,
        ),
      ])
    : Object.freeze([]);
  return Object.freeze({
    priorConversationMessages,
    historyMessages: Object.freeze(
      historyMessages.map((message) => toRequestHistoryMessage(message, params.source.scope)),
    ),
    compactableTurnCount,
    ...(protectedTurnCount && uncoveredTurns.length ? { recent: {
      turns: uncoveredTurns.length - compactableTurnCount,
      messages: uncoveredTurns.slice(compactableTurnCount)
        .reduce((count, turn) => count + turn.userMessages.length + 1, 0),
    } } : {}),
    checkpointRevision: params.checkpoint?.revision ?? 0,
    sourceRevision: params.source.sourceRevision,
  });
}

function toRequestHistoryMessage(
  message: SessionMessage,
  scope?: SessionMemoryScope,
): RequestHistoryMessage {
  const executionHistory = isExecutionSessionMemoryScope(scope);
  const executionReceipt = executionHistory ? undefined : readTurnExecutionReceipt(message);
  return Object.freeze({
    id: message.id,
    role: message.role,
    content: executionHistory ? projectVisibleExecutionHistoryContent(message) : message.content,
    createdAt: message.createdAt,
    ...(message.requestId ? { requestId: message.requestId } : {}),
    ...(executionReceipt ? { executionReceipt } : {}),
    ...(isAssistantInitiativeMessage(message) ? { assistantInitiativeId: message.initiative!.proposalId } : {}),
  });
}
