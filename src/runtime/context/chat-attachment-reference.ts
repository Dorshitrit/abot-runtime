import { markInvocationContextMessage } from "../../model-gateway/protocol/invocation-context.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { canReadChatAttachments, responseAttachmentContext, workerAttachmentContext } from "../attachments/catalog.js";

const workerReferences = new WeakSet<ChatMessage>();

/** Keep the request's metadata separate from user intent, history and tool evidence. */
export function chatAttachmentReferences(
  context: string | undefined,
  projection: "decision" | "answer",
): readonly ChatMessage[] {
  if (!context) return [];
  const content = projection === "decision" ? context : responseAttachmentContext(context);
  if (!content) return [];
  return [markInvocationContextMessage({ role: "system", content })];
}

/** Only the assigned capabilities, never a filename in the objective, establish reader availability. */
export function workerAttachmentReferences(
  context: string | undefined,
  selection: Readonly<{ capabilities: readonly { capabilityId: string }[]; executionPending: boolean }>,
): readonly ChatMessage[] {
  if (!context || selection.executionPending) return [];
  if (!canReadChatAttachments(selection.capabilities)) return [];
  const content = workerAttachmentContext(context);
  if (!content) return [];
  const message = markInvocationContextMessage({ role: "system", content });
  workerReferences.add(message);
  return [message];
}

/** Selection freezes the ID. Retain the index for reselection only, outside controls and result authoring. */
export function withoutWorkerAttachmentReferences(messages: readonly ChatMessage[]): readonly ChatMessage[] {
  return messages.filter(message => !workerReferences.has(message));
}
