import type { ChatMessage } from "../../model-gateway/types.js";
import type { ModelStepCompactionPreparationContext } from "../model/context-compaction-contracts.js";
import type { SemanticCompactionSource } from "./semantic-compaction/contracts.js";

type UncoveredSource = Readonly<{ index: number; source: SemanticCompactionSource }>;

const NO_RETAINED_SOURCE_REFS: ReadonlySet<string> = Object.freeze(new Set<string>());

/**
 * Results the consumer has not read yet stay out of compaction, so older sources are compacted
 * first. Nothing is retained when no older source remains, or when the boundary cannot confirm
 * that the retained projection is admitted.
 */
export function selectRetainedCompactionSourceRefs(params: Readonly<{
  messages: readonly ChatMessage[];
  uncovered: readonly UncoveredSource[];
  retainedToolCallIds: readonly string[] | undefined;
  context: ModelStepCompactionPreparationContext | undefined;
}>): ReadonlySet<string> {
  if (!canConfirmRetainedProjection(params.context)) return NO_RETAINED_SOURCE_REFS;
  const toolCallIds = new Set(params.retainedToolCallIds ?? []);
  if (toolCallIds.size === 0) return NO_RETAINED_SOURCE_REFS;
  const retained = params.uncovered.filter(({ index }) =>
    belongsToRetainedToolCalls(params.messages[index], toolCallIds),
  );
  if (retained.length === 0) return NO_RETAINED_SOURCE_REFS;
  if (retained.length === params.uncovered.length) return NO_RETAINED_SOURCE_REFS;
  return new Set(retained.map(({ source }) => source.sourceRef));
}

/** A repair cycle already follows a rejected projection, so it compacts every source. */
function canConfirmRetainedProjection(context: ModelStepCompactionPreparationContext | undefined): boolean {
  if (!context?.canAdmitProjection) return false;
  if (context.projectionRepair) return false;
  return context.recompactFromSources !== true;
}

function belongsToRetainedToolCalls(
  message: ChatMessage | undefined,
  toolCallIds: ReadonlySet<string>,
): boolean {
  if (!message) return false;
  if (message.role === "tool") return toolCallIds.has(message.toolCallId);
  if (message.role !== "assistant") return false;
  const toolCalls = message.toolCalls ?? [];
  if (toolCalls.length === 0) return false;
  return toolCalls.every(({ callId }) => toolCallIds.has(callId));
}
