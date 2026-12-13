import { isInvocationContextMessage } from "../../../model-gateway/protocol/invocation-context.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import type { LearningKnowledgeEntry } from "../maturation/contracts.js";
import { LONG_TERM_MEMORY_MESSAGE_KIND } from "../projection.js";

type Fact = Pick<LearningKnowledgeEntry, "content" | "tags">;
export type AuthoringDisplayEntry = Readonly<{
  ref: string;
  kind: LearningKnowledgeEntry["kind"];
  mutable: boolean;
  certainty: LearningKnowledgeEntry["certainty"];
}> & (Fact | Readonly<{ contentAndTagsFrom: string }>);

/** Reuse identical display data only. Target identity and edit authority stay in the original map. */
export function projectAuthoringEntries(
  targets: ReadonlyMap<string, LearningKnowledgeEntry>,
  passiveMessage?: ChatMessage,
): readonly AuthoringDisplayEntry[] {
  const memories = visiblePassiveMemories(passiveMessage);
  return [...targets].map(([ref, entry]) => {
    const { kind, mutable, certainty, content, tags } = entry;
    const fields = { ref, kind, mutable, certainty };
    if (kind === "memory") {
      const index = memories.findIndex(memory => hasSameDisplayData(memory, entry));
      if (index >= 0) return { ...fields, contentAndTagsFrom: `memories[${index}]` };
    }
    return { ...fields, content, tags };
  });
}

function hasSameDisplayData(memory: Fact, entry: Fact): boolean {
  return memory.content === entry.content && memory.tags.length === entry.tags.length &&
    memory.tags.every((tag, index) => tag === entry.tags[index]);
}

/** Only the root's complete, co-present automatic reference can supply display data. */
function visiblePassiveMemories(message?: ChatMessage): readonly Fact[] {
  if (!message || message.role !== "system" || !isInvocationContextMessage(message)) return [];
  try {
    const capsule = JSON.parse(message.content);
    if (capsule?.kind !== LONG_TERM_MEMORY_MESSAGE_KIND || capsule.authority !== "passive_reference") return [];
    if (!Array.isArray(capsule.memories) || !capsule.memories.every(isDisplayFact)) return [];
    return capsule.memories;
  } catch {
    return [];
  }
}

function isDisplayFact(value: unknown): value is Fact {
  if (!value || typeof value !== "object") return false;
  if (!("content" in value) || typeof value.content !== "string") return false;
  return "tags" in value && Array.isArray(value.tags) && value.tags.every(tag => typeof tag === "string");
}
