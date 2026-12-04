import { projectSuperContinuation } from "./continuation-projection.js";
import { countModelInputTokens } from "../../model/input-token-count.js";
import { estimateMessagesTokens } from "../token-estimator.js";
import { buildCheckpointMessage } from "../semantic-compaction/checkpoint-message.js";
import type {
  SemanticCompactionCandidate,
  SemanticCompactionSource,
} from "../semantic-compaction/contracts.js";
import type { SemanticCompactionGenerationParams } from "../semantic-compaction/generation-contracts.js";
import { prepareReplacementCompactionBudget } from "../semantic-compaction/replacement-budget.js";
import { createContextAdmissionError, resolveRequestBudgetInputTokens } from "../request-context-budget.js";
import { projectCompactionSourceInput } from "../compaction-source-input.js";
import { superFoldedDigestHeader } from "./source-fold.js";
import {
  createSuperContinuation,
  SUPER_CONTINUATION_MAX_CHARACTERS,
} from "./continuation.js";

const MAX_SOURCE_DIGEST_CHARACTERS = 2_400;

/** Plan compact writing allowances; final admission still measures actual tokens. */
export async function prepareSuperCheckpointBudget(
  params: SemanticCompactionGenerationParams,
  sources: readonly SemanticCompactionSource[],
) {
  const budget = prepareReplacementCompactionBudget(params);
  const skeleton: SemanticCompactionCandidate = {
    ...params.binding,
    kind: "runtime_semantic_compaction_checkpoint_v2",
    scopeId: params.scopeId,
    sourceRevision: params.sourceRevision,
    sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({
      sourceRef,
      sourceFingerprint,
      digest: "",
    })),
    continuation: createSuperContinuation(""),
  };
  const baseline = await Promise.all(budget.consumers.map(consumer => measureCheckpoint(params, skeleton, consumer)));
  const overhead = Math.max(...baseline.map(size => size.inputTokens));
  // One token per planned character leaves room for ordinary prose. This is a
  // writing target, not a token-count guarantee for arbitrary scripts/providers.
  // A minimal, source-bound checkpoint retains embedded receipt fields, catalog and schema.
  // Counting it through the caller's projection works even when no standalone message exists.
  const floor = await params.assessCheckpointProjection?.({
    ...skeleton, continuation: createSuperContinuation("."),
    sourceDigests: skeleton.sourceDigests.map((identity, index) => {
      const minimalFold = superFoldedDigestHeader(projectCompactionSourceInput(sources[index]!)) + ".";
      const held = params.previous?.sourceDigests[index]?.digest;
      return { ...identity, digest: held && held.length < minimalFold.length ? held : minimalFold };
    }),
  });
  if (floor && !floor.fits)
    throw createContextAdmissionError("context_compaction_envelope_exceeds_available_input", budget.consumer, floor);
  const floorTokens = floor ? resolveRequestBudgetInputTokens(floor.budget) : undefined;
  const writingRoom = Math.min(budget.checkpointTokenAllowance - overhead,
    floor && floorTokens !== undefined ? floor.budget.availableInputTokens - floorTokens : Infinity);
  const availableCharacters = Math.floor(writingRoom - SUPER_CONTINUATION_MAX_CHARACTERS);
  const minimums = sources.map(() => 256);
  const minimumTotal = minimums.reduce((sum, value) => sum + value, 0);
  // Minimum writing targets may exceed the allowance; only the actual checkpoint
  // can establish whether all retained evidence fits its consumers.
  const distributable = Math.max(0, availableCharacters - minimumTotal);
  const totalWeight = sources.reduce(
    (sum, source) => sum + source.content.length,
    0,
  );
  const sourceCharacterLimits = sources.map((source, index) =>
    Math.min(
      MAX_SOURCE_DIGEST_CHARACTERS,
      minimums[index]! +
        Math.floor((distributable * source.content.length) / totalWeight),
    ),
  );
  return Object.freeze({
    budget: Object.freeze({ ...budget, estimated: Object.freeze(baseline.map(size => size.estimated)) }),
    floor,
    sourceCharacterLimits: Object.freeze(sourceCharacterLimits),
  });
}

export async function doesSuperCheckpointFit(
  params: SemanticCompactionGenerationParams,
  candidate: SemanticCompactionCandidate,
  budget: Awaited<ReturnType<typeof prepareSuperCheckpointBudget>>["budget"],
): Promise<boolean> {
  for (const [index, consumer] of budget.consumers.entries()) {
    const size = await measureCheckpoint(params, candidate, consumer);
    if (size.estimated !== budget.estimated[index])
      throw new Error("context_compaction_checkpoint_tokens_exceeded");
    if (!isWithinCheckpointAllowance(size.inputTokens, consumer.checkpointTokenAllowance))
      return false;
  }
  return true;
}

async function measureCheckpoint(
  params: SemanticCompactionGenerationParams,
  candidate: SemanticCompactionCandidate,
  consumer: ReturnType<
    typeof prepareReplacementCompactionBudget
  >["consumers"][number],
) {
  params.request.abortSignal.throwIfAborted();
  const messages = [
    buildCheckpointMessage(candidate, {
      projectContinuation: projectSuperContinuation,
    }),
  ];
  const measured = await countModelInputTokens({
    request: params.request,
    modelStep: consumer.consumer,
    abortSignal: params.request.abortSignal,
    invocation: consumer.admission.invocation,
    messages,
    format: { type: "text" },
  });
  params.request.abortSignal.throwIfAborted();
  return { inputTokens: measured ?? estimateMessagesTokens(messages, consumer.admission.budget.tokenEstimation), estimated: measured === undefined };
}

function isWithinCheckpointAllowance(
  tokens: number,
  allowance: number,
): boolean {
  return tokens <= allowance;
}
