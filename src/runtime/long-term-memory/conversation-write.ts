import type { ConversationMemoryWrite, LongTermMemoryRecord } from "./contracts.js";
import type { MemoryListItem } from "./management/contracts.js";

type ConversationOwner = Pick<ConversationMemoryWrite, "sessionId" | "requestId">;

/** Only a local authoring commit can bind its writer. JSON management calls cannot supply it. */
export const CONVERSATION_WRITE_OWNER = Symbol("conversationWriteOwner");

/** Keep only the author of the current content. Re-confirming an existing fact
 * or consuming a candidate does not transfer ownership of the original text. */
export function conversationWriteFields(
  owner: ConversationOwner | undefined,
  content: string,
  previous?: LongTermMemoryRecord,
): Pick<LongTermMemoryRecord, "conversationWrite"> {
  if (!owner) return {};
  if (previous?.content === content)
    return previous.conversationWrite ? { conversationWrite: previous.conversationWrite } : {};
  const { sessionId, requestId } = owner;
  return {
    conversationWrite: Object.freeze({ sessionId, requestId, action: previous ? "updated" : "created" }),
  };
}

/** Conversation correlation is exclusive to the session query. */
export function withoutConversationWrite(record: LongTermMemoryRecord): LongTermMemoryRecord {
  if (!record.conversationWrite) return record;
  const { conversationWrite: _write, ...memory } = record;
  return Object.freeze(memory);
}

/** Identify an explicit chat write in management views without exposing its owner. */
export function projectMemoryListItem(record: LongTermMemoryRecord): MemoryListItem {
  const item = withoutConversationWrite(record);
  return record.conversationWrite && record.provenance.kind === "manual" && record.provenance.source === "management_api"
    ? Object.freeze({ ...item, savedFromChat: true as const })
    : item;
}
