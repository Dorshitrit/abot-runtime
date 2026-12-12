import type { SessionMessage, SessionRecord } from "../../sessions/types.js";
import type { RequestHistoryMessage } from "../context/request-context-contracts.js";
import { isAssistantInitiativeMessage } from "../../sessions/assistant-initiative.js";
import { readTurnExecutionReceipt } from "../../sessions/memory/turn-execution-receipt.js";

export function snapshotRequestHistory(
  session: SessionRecord,
): RequestHistoryMessage[] {
  return session.messages.filter(isRequestHistoryMessage).map(toRequestHistoryMessage);
}

function toRequestHistoryMessage(message: SessionMessage): RequestHistoryMessage {
  const executionReceipt = readTurnExecutionReceipt(message);
  return {
    id: message.id,
    role: message.role,
    content: message.content,
    createdAt: message.createdAt,
    ...(message.requestId ? { requestId: message.requestId } : {}),
    ...(message.grounding ? { grounding: message.grounding } : {}),
    ...(executionReceipt ? { executionReceipt } : {}),
    ...(isAssistantInitiativeMessage(message)
      ? { assistantInitiativeId: message.initiative!.proposalId }
      : {}),
  };
}

function isRequestHistoryMessage(message: SessionMessage): boolean {
  return message.kind !== "tool_approval_request";
}
