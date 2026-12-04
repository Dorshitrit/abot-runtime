import { publicMessage, SpaceError, spaceLabel, spaceNumber, spacePage, spaceText,
  type Discussion, type HistoryEntry, type SpaceActor, type SpaceInput, type SpaceMessage } from "./space-model.js";

export function messagesBefore(discussion: Discussion, before: unknown) {
  const end = Math.min(spacePage(before, discussion.messages.length + 1, 1) - 1, discussion.messages.length);
  const start = Math.max(0, end - 40);
  return { messages: discussion.messages.slice(start, end).map(publicMessage), hasOlder: start > 0 };
}

export function archiveMessagesBefore(discussion: Discussion, before: unknown) {
  const end = Math.min(spacePage(before, discussion.messages.length + 1, 1) - 1, discussion.messages.length);
  let start = end, chars = 0;
  while (start > 0 && end - start < 16) {
    const next = discussion.messages[start - 1];
    if (chars + next.text.length > 5000) break;
    chars += next.text.length;
    start -= 1;
  }
  return { messages: discussion.messages.slice(start, end).map(publicMessage), hasOlder: start > 0 };
}

export function listHistory(history: HistoryEntry[], before: unknown) {
  const end = Math.min(spacePage(before, history.length + 1, 1) - 1, history.length);
  const start = Math.max(0, end - 30);
  return { discussions: history.slice(start, end).reverse(), nextBefore: start ? start + 1 : null };
}

export function archiveSummary(discussion: Discussion): HistoryEntry {
  if (!discussion.endedAt) throw new Error("An active discussion cannot be archived.");
  return { id: discussion.id, title: discussion.title, endedAt: discussion.endedAt,
    participants: [...new Set(discussion.messages.map(message => message.author))], messageCount: discussion.messages.length };
}

function acknowledgedCursor(discussion: Discussion, memberId: string, value: unknown) {
  const cursor = discussion.cursors[memberId] ?? { acked: 0, offered: 0 };
  if (value === undefined) return cursor;
  const ack = spaceNumber(value, "acknowledgement");
  if (ack > cursor.offered) throw new SpaceError(409, "Cannot acknowledge messages that have not been offered.");
  cursor.acked = Math.max(cursor.acked, ack);
  return cursor;
}

export function readDiscussion(discussion: Discussion, memberId: string, ack: unknown) {
  const cursor = acknowledgedCursor(discussion, memberId, ack);
  const messages = [];
  let chars = 0, through = cursor.acked, more = false;
  for (let i = cursor.acked; i < discussion.messages.length; i++) {
    const message = discussion.messages[i];
    if (message.memberId === memberId) continue;
    if (messages.length === 16 || chars + message.text.length > 5000) { more = true; break; }
    chars += message.text.length;
    messages.push(publicMessage(message));
    through = message.id;
  }
  cursor.offered = Math.max(cursor.offered, through);
  discussion.cursors[memberId] = cursor;
  return { discussionId: discussion.id, topic: discussion.title, messages, through, more, stopped: discussion.endedAt !== null };
}

export function addMessage(discussion: Discussion, actor: SpaceActor, text: string): SpaceMessage {
  const row = { id: discussion.messages.length + 1, memberId: actor.id, author: actor.name, text,
    createdAt: new Date().toISOString() };
  discussion.messages.push(row);
  return row;
}

export function submitMessage(discussion: Discussion, actor: SpaceActor, input: SpaceInput) {
  const requestId = spaceLabel(input.requestId, "Request ID", 128);
  const text = spaceText(input.text, "Message", 2500);
  const finish = input.action === "finish";
  const existing = discussion.messages.find(message => message.memberId === actor.id && message.requestId === requestId);
  if (existing) {
    if (existing.text !== text || Boolean(existing.finish) !== finish) {
      throw new SpaceError(409, "This request ID was already used for a different message.");
    }
    return { id: existing.id, stopped: discussion.endedAt !== null };
  }
  if (discussion.endedAt) throw new SpaceError(409, "This discussion has ended.");
  if (!actor.owner) {
    const cursor = acknowledgedCursor(discussion, actor.id, input.ack);
    if (finish && discussion.messages.some(message => message.id > cursor.acked && message.memberId !== actor.id)) {
      throw new SpaceError(409, "Read and acknowledge the latest messages before ending the discussion.");
    }
    discussion.cursors[actor.id] = cursor;
  }
  const row = addMessage(discussion, actor, text);
  row.requestId = requestId;
  if (finish) {
    row.finish = true;
    discussion.endedAt = row.createdAt;
  }
  return { id: row.id, stopped: discussion.endedAt !== null };
}
