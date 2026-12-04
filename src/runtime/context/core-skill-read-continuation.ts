import type { ChatMessage } from "../../model-gateway/types.js";
import type { RoleSkillRead } from "../orchestration/role-calls/skill-read.js";

// The ledger reconstructs this binding on resume. It is never provider or checkpoint data.
const resultsByAction = new WeakMap<ChatMessage, readonly ChatMessage[]>();

export function buildCoreSkillReadAction(
  read: RoleSkillRead,
  results: readonly ChatMessage[],
): ChatMessage {
  const action: ChatMessage = Object.freeze({
    role: "assistant",
    content: JSON.stringify({ decision: {
      action: read.operation,
      ...(read.operation === "read_skills" ? { skillIds: read.selectors } : {}),
    } }),
  });
  resultsByAction.set(action, results);
  return action;
}

/** Count only this action's exact result objects replaced in this projection. */
export function projectCoreSkillReadAction(
  message: ChatMessage,
  replacedResults: ReadonlySet<ChatMessage>,
): ChatMessage | undefined {
  const results = resultsByAction.get(message);
  if (!results) return message;
  const remaining = results.filter((result) => !replacedResults.has(result));
  if (remaining.length === results.length) return message;
  if (remaining.length === 0) return undefined;

  // A later projection may cover the rest. Keep speculative projections independent.
  const partial = Object.freeze({ ...message });
  resultsByAction.set(partial, Object.freeze(remaining));
  return partial;
}
