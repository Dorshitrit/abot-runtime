import {
  createSemanticCompactionSha256Fingerprint,
  type SemanticCompactionCheckpoint,
  type SemanticCompactionSource,
} from "../../context/semantic-compaction/contracts.js";
import type { ChatMessage, ModelGatewayToolCall } from "../../../model-gateway/types.js";
import { projectCheckpointMessages } from "../../context/model-step-compaction-projection.js";
import { decisionEvidencePolicy } from "./evidence-lifecycle.js";
import { generateSemanticCompactionCandidateBatched } from "../../context/semantic-compaction/run.js";
import type { SemanticCompactionGenerationParams } from "../../context/semantic-compaction/generation-contracts.js";

/** FIFO stops once the suffix fits. Run notes archive the queue together, using the compactor's own batch budget. */
export async function generateExecutionFifoSummary(
  params: SemanticCompactionGenerationParams,
  restoreActions: () => readonly ChatMessage[],
  indexPrevious?: (checkpoint: SemanticCompactionCheckpoint) => SemanticCompactionCheckpoint,
) {
  const assess = params.assessCheckpointProjection;
  const results = params.sources.filter(source => source.sourceRef.startsWith("tool-result:"));
  if (!assess || !results.length) return generateSemanticCompactionCandidateBatched(params);
  const paired = { ...params, projectSourceInput: pairResultArguments(params, restoreActions) };
  if (params.requiresFullCoverage) return generateSemanticCompactionCandidateBatched(paired);

  let previous = params.previous;
  const groups = indexPrevious ? [results] : results.map(source => [source]);
  for (const [index, sources] of groups.entries()) {
    const candidate = await generateSemanticCompactionCandidateBatched({
      ...paired, sources, previous: indexPrevious && previous ? indexPrevious(previous) : previous,
      laterRecordedResultCount: indexPrevious ? undefined : groups.length - index - 1,
      inheritedSourceDigests: previous ? undefined : params.inheritedSourceDigests,
      // Intermediate prefixes are allowed to exceed the decision window.
      checkCheckpointCapacity: undefined,
    });
    // Keep saved notes intact when the compactor sees only their index. Drain the result queue
    // before returning to the decision, so the last large result cannot fill the window again.
    if (indexPrevious && previous) {
      const prior = new Map(previous.sourceDigests.map(row => [row.sourceRef, row]));
      previous = { ...candidate, sourceDigests: candidate.sourceDigests.map(row =>
        row.sourceRef.startsWith("tool-result:") ? prior.get(row.sourceRef) ?? row : row) };
    } else previous = candidate;
    if ((await assess(previous)).fits) return previous;
  }
  // Non-tool evidence may also need compaction once the raw result queue is exhausted.
  const remaining = params.sources.filter(source => !source.sourceRef.startsWith("tool-result:"));
  if (!remaining.length) return previous!;
  return generateSemanticCompactionCandidateBatched({
    ...params, sources: remaining, previous, inheritedSourceDigests: undefined,
  });
}

/** The compactor gets the arguments of this result only. The store keeps the original bytes. */
function pairResultArguments(
  params: SemanticCompactionGenerationParams, restoreActions: () => readonly ChatMessage[],
): NonNullable<SemanticCompactionGenerationParams["projectSourceInput"]> {
  const actions = new Map<string, ModelGatewayToolCall>();
  for (const source of params.sources) {
    if (!source.sourceRef.startsWith("tool-action:")) continue;
    for (const call of (JSON.parse(source.content) as ChatMessage).toolCalls ?? []) actions.set(call.callId, call);
  }
  let restored = false;
  const cache = new WeakMap<SemanticCompactionSource, SemanticCompactionSource>();
  return source => {
    const input = params.projectSourceInput?.(source) ?? source;
    if (!source.sourceRef.startsWith("tool-result:")) return input;
    const cached = cache.get(source);
    if (cached) return cached;
    const result = JSON.parse(input.content) as ChatMessage;
    if (result.role !== "tool") return input;
    // A checkpoint regenerated from stored results may have no native actions left in its input.
    if (!actions.has(result.toolCallId) && !restored) {
      for (const message of restoreActions()) {
        for (const call of message.toolCalls ?? []) if (!actions.has(call.callId)) actions.set(call.callId, call);
      }
      restored = true;
    }
    const call = actions.get(result.toolCallId);
    if (call?.name !== result.toolName) return input;
    const content = JSON.stringify({ ...result, callArguments: call.arguments });
    const paired = { sourceRef: input.sourceRef, sourceFingerprint: createSemanticCompactionSha256Fingerprint(content), content };
    cache.set(source, paired);
    return paired;
  };
}

/** The shared projector removes covered results. Keep the native call list paired with the raw suffix. */
export const projectExecutionFifoSummary: typeof projectCheckpointMessages = (...args) => {
  const projected = projectCheckpointMessages(...args);
  const covered = new Set(args[2].sourceDigests.map(source => source.sourceRef));
  const visible = new Set(projected.flatMap(message => message.role === "tool" ? [message.toolCallId] : []));
  const deferred = new Map<string, ChatMessage>();
  const messages: ChatMessage[] = [];
  for (const message of projected) {
    if (message.role === "assistant" && message.toolCalls) {
      const kept = message.toolCalls.filter(call =>
        visible.has(call.callId) || !covered.has(`tool-result:${call.callId}`));
      if (kept.length !== message.toolCalls.length) {
        // A checkpoint can have been inserted between this action and its remaining results.
        if (kept.length) deferred.set(kept[0]!.callId, { ...message, toolCalls: kept });
        continue;
      }
    }
    if (message.role === "tool") {
      const action = deferred.get(message.toolCallId);
      if (action) messages.push(action);
    }
    messages.push(message);
  }
  return messages;
};

/** A partial FIFO prefix can describe its sources but cannot establish the current state of the whole call. */
export const projectDecisionFifoSummary: typeof projectCheckpointMessages = (
  messages, scopeId, checkpoint, overrides, superOwned, recordVerified, options,
) => {
  return projectExecutionFifoSummary(messages, scopeId, checkpoint, overrides, superOwned, recordVerified,
    { ...options, ...decisionEvidencePolicy });
};
