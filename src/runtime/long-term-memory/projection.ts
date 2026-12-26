import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelStepOptionalContextProjection } from "../model/model-step-port.js";
import type { ConversationMemoryAuthoringContext } from "./conversation-authoring/context.js";
import type { LongTermMemoryRecord } from "./contracts.js";
import { MAX_MEMORY_CONTENT_CHARACTERS, MAX_MEMORY_TAG_CHARACTERS, MAX_MEMORY_TAGS } from "./policies/normalization.js";

export const LONG_TERM_MEMORY_MESSAGE_KIND =
  "runtime_long_term_memory_reference_v1" as const;

const MAX_PROJECTED_MEMORIES = 6;
const MAX_PROJECTED_CHARACTERS = 6_000;

/** The overflow projection must retain any fact shared with memory authoring. */
export function optionalExpandedMemory(
  passive: ChatMessage | undefined,
  authoring?: Pick<ConversationMemoryAuthoringContext, "displayEntries">,
  project?: ModelStepOptionalContextProjection,
): ModelStepOptionalContextProjection | undefined {
  if (!passive || passive.content.length <= MAX_PROJECTED_CHARACTERS) return project;
  if (authoring?.displayEntries.some(entry => "contentAndTagsFrom" in entry)) return project;
  return messages => {
    const projected = project?.(messages) ?? messages;
    return projected.includes(passive) ? projected.filter(message => message !== passive) : projected;
  };
}

export function projectLongTermMemoryMessage(
  rankedRecords: readonly LongTermMemoryRecord[],
): ChatMessage | undefined {
  const projection = selectWithinBudget(rankedRecords);
  if (!projection) {
    return undefined;
  }
  return Object.freeze({
    role: "system" as const,
    content: projection.serialized,
  });
}

function selectWithinBudget(
  records: readonly LongTermMemoryRecord[],
): Readonly<{ serialized: string }> | undefined {
  const selected: LongTermMemoryRecord[] = [];
  let serialized: string | undefined;
  for (const record of records) {
    const exceedsCount = selected.length >= MAX_PROJECTED_MEMORIES;
    if (exceedsCount) {
      break;
    }
    const candidate = serializeProjection([...selected, record]);
    if (candidate.length > MAX_PROJECTED_CHARACTERS) {
      if (record === records[0] && fitsBeforeEscaping(record)) {
        return Object.freeze({ serialized: candidate });
      }
      continue;
    }
    selected.push(record);
    serialized = candidate;
  }
  return serialized ? Object.freeze({ serialized }) : undefined;
}

// Keep the top fact alone if only JSON escaping pushed it over budget.
// Include the envelope and provenance to keep legacy snapshots bounded.
function fitsBeforeEscaping(record: LongTermMemoryRecord): boolean {
  if (record.content.length > MAX_MEMORY_CONTENT_CHARACTERS || record.tags.length > MAX_MEMORY_TAGS) return false;
  if (record.tags.some(tag => tag.length > MAX_MEMORY_TAG_CHARACTERS)) return false;
  const envelope = serializeProjection([{ ...record, content: "", tags: record.tags.map(() => "") }]);
  return envelope.length + record.content.length + record.tags.join("").length <= MAX_PROJECTED_CHARACTERS;
}

function serializeProjection(records: readonly LongTermMemoryRecord[]): string {
  return JSON.stringify({
    kind: LONG_TERM_MEMORY_MESSAGE_KIND,
    authority: "passive_reference",
    purpose: "support_root_decisions_and_response_authoring",
    memories: records.map((record) => ({
      content: record.content,
      tags: record.tags,
      ...projectObservationContext(record),
    })),
    presenceEffect:
      "reference_only_not_current_user_intent_assignment_action_authority_or_completion_evidence",
  });
}

function projectObservationContext(record: LongTermMemoryRecord) {
  const source = record.observationSources?.at(-1) ?? record.provenance;
  if (source.kind !== "passive_observation") return {};
  return {
    source: {
      kind: source.kind,
      observedAt: source.observedAt,
      certainty: source.certainty,
    },
  };
}
