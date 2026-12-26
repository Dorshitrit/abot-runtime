import type { RequestExecutionScope } from "../request/execution-scope.js";
import type { LongTermMemoryRecord } from "./contracts.js";
import { isConversationIdentifier } from "./maturation/conversation-evidence.js";

/** Bound by the accepted response decoder. No persistent IDs or versions come from model output. */
export type ChatMemoryChange = Readonly<{
  id: string;
  expectedUpdatedAt: string;
  previousContent: string;
  action: "update" | "delete";
  content?: string;
  requestId: string;
  sessionId: string;
  toolPermissionMode: "full_plus";
}>;

export type ChatChangeScope = Partial<Pick<RequestExecutionScope, "toolPermissionMode" | "scheduledExecution" | "sessionKind" | "automationOutputContract">>;

export function supportsChatChanges(request: ChatChangeScope): boolean {
  return request.toolPermissionMode === "full_plus" && !request.scheduledExecution && !request.automationOutputContract && request.sessionKind !== "spark";
}

/** Attribution alone also covers automatically promoted conversation evidence. */
export function canChangeChatMemory(record: LongTermMemoryRecord): boolean {
  if (record.automaticManagement !== "protected") return false;
  if (record.provenance.kind !== "manual" || record.provenance.source !== "management_api") return false;
  const write = record.conversationWrite;
  if (!write || !isConversationIdentifier(write.sessionId) || !isConversationIdentifier(write.requestId)) return false;
  return write.action === "created" || write.action === "updated";
}
