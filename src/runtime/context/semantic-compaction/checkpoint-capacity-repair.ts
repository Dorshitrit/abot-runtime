import type { ChatMessage, ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import type { ModelStep } from "../../../shared/model-steps.js";
import { invokeStructuredModelStep } from "../../model/invoke-structured-step.js";
import { assertBoundModelStepSteeringCurrent } from "../../model/model-step-steering.js";
import { ModelOutputIncompleteError } from "../../model/provider-completion.js";
import { resolveRequestSteeringInbox } from "../../request/request-steering.js";
import { traceDebug } from "../../observability/debug-logger.js";
import { projectOwnedCompactionSourceInput } from "../compaction-source-input.js";
import { excerptCheckpointEvidence, fitCheckpointEvidenceExcerpts } from "./checkpoint-excerpt.js";
import { assertValidSemanticCompactionCheckpoint, CONTEXT_COMPACTION_MODEL_STEP,
  type SemanticCompactionCandidate, type SemanticCompactionSource } from "./contracts.js";
import type { SemanticCompactionSourceSlice } from "./chunking.js";
import { assessSemanticCompactionMessagesForAdmission } from "./generation-admission.js";
import { projectPreservationObjective } from "./generation-input.js";
import type { SemanticCompactionGenerationParams } from "./generation-contracts.js";
import { MINIMAL_COMPACTION_EVIDENCE_REQUIREMENTS } from "./minimal-instructions.js";
import { executionObservationCoverageInstructions } from "./execution-evidence-instructions.js";
import { parseSemanticCompactionOutput } from "./parser.js";
import { bindSemanticCompactionSourceSlots } from "./source-slots.js";

// A rescue pass works on the heaviest accounts. Leave already compact facts alone, and
// never ask a source to pay the entire checkpoint's deficit or rewrite an unlimited inventory.
const MINIMUM_DIGEST_WRITING_TARGET = 64;
const MAX_TARGETED_SOURCES = 32;
const MAX_CONSECUTIVE_UNCHANGED = 2;

export type CheckpointCapacityAssessment = Readonly<{
  sizes: readonly Readonly<{ consumer: ModelStep; scope: "checkpoint" | "complete_input";
    inputTokens: number; availableInputTokens: number; fits: boolean }>[];
  failure(): Error;
}>;

export function assertCheckpointRepairCurrent(params: SemanticCompactionGenerationParams, signal: AbortSignal): void {
  signal.throwIfAborted();
  assertBoundModelStepSteeringCurrent(resolveRequestSteeringInbox(params.request.requestSteering), params.boundSteeringVersion);
}

/** Tighten a parsed checkpoint under the same measured limits that rejected it. */
export async function repairMeasuredCheckpointCapacity(
  params: SemanticCompactionGenerationParams,
  candidate: SemanticCompactionCandidate,
  measurement: CheckpointCapacityAssessment,
  measure: (candidate: SemanticCompactionCandidate, signal: AbortSignal) => Promise<CheckpointCapacityAssessment>,
  retainedCount: number,
  coveredSlice?: SemanticCompactionSourceSlice,
): Promise<SemanticCompactionCandidate> {
  const { abortSignal } = params.request;
  const assertCurrent = () => assertCheckpointRepairCurrent(params, abortSignal);
  assertCurrent();
  const rejectedSizes = measurement.sizes;
  const sources = candidate.sourceDigests.map(({ sourceRef, sourceFingerprint }) =>
    params.request.contextCompactionStore?.materializeSource(sourceRef, sourceFingerprint));
  const missingEvidence = new Map<number, string>();
  for (const [index, row] of candidate.sourceDigests.entries()) {
    if (index < retainedCount) continue;
    if (/[\p{L}\p{N}]/u.test(row.digest)) continue;
    const source = sources[index];
    const content = source && readCoveredSource(params, source, coveredSlice).trim();
    if (!content) throw measurement.failure();
    // Punctuation can be the actual source. Otherwise replace this unproven account using the
    // exact evidence already read; a plausible digest for a different row cannot validate it.
    if (content !== row.digest) missingEvidence.set(index, content);
  }
  const reducible = candidate.sourceDigests.map(({ digest }, index) => ({ index, length: digest.length }))
    .filter(({ index, length }) => sources[index] &&
      (missingEvidence.has(index) || length > MINIMUM_DIGEST_WRITING_TARGET ||
        excerptCheckpointEvidence(candidate.sourceDigests[index]!.digest, 0).length < length));
  // Keep earlier evidence intact whenever the new digests can absorb the deficit.
  // Only widen a failed repair. Its model call limits and measured progress carry over.
  const fresh = reducible.filter(row => row.index >= retainedCount);
  const passes = fresh.length && fresh.length < reducible.length ? [fresh, reducible] : [reducible];
  const attemptedSources = new Set<number>();
  let consecutiveUnchanged = 0;
  for (const rows of passes) {
    if (!rows.length) break;
    // Preserve the real continuation, exact source keys and digests whose originals are unavailable.
    // The floor is only a measurement. It can never become a candidate for admission or commit.
    const eligible = new Set(rows.map(({ index }) => index));
    const floor = await measure({ ...candidate, sourceDigests: candidate.sourceDigests.map(
      (digest, index) => eligible.has(index) ? { ...digest, digest: "." } : digest,
    ) }, abortSignal);
    assertCurrent();
    const exceededFloor = floor.sizes.filter(size => !size.fits);
    if (exceededFloor.length) {
      traceDebug("runtime.context.compaction", "checkpoint.floor_rejected", {
        requestId: params.request.requestId, scopeId: params.scopeId, exceeded: exceededFloor,
      });
      continue;
    }
    const fraction = Math.min(1, ...measurement.sizes.map((size, index) =>
      (size.availableInputTokens - floor.sizes[index]!.inputTokens) /
      Math.max(1, size.inputTokens - floor.sizes[index]!.inputTokens)));
    const ranked = rows.filter(({ index, length }) => length > MINIMUM_DIGEST_WRITING_TARGET && !attemptedSources.has(index))
      .sort((a, b) => b.length - a.length).slice(0, MAX_TARGETED_SOURCES - attemptedSources.size);
    for (const { index, length } of ranked) {
      if (consecutiveUnchanged >= MAX_CONSECUTIVE_UNCHANGED) break;
      assertCurrent();
      attemptedSources.add(index);
      const targetCharacters = Math.max(MINIMUM_DIGEST_WRITING_TARGET, Math.floor(length * fraction));
      const attempted = await tightenSourceDigest(params, candidate, sources[index]!, index, targetCharacters, coveredSlice);
      assertCurrent();
      if (!attempted) continue; // The admissible originals later in this pass can still contribute.
      const replacement = attempted.digest;
      if (!replacement || replacement.length >= length) {
        consecutiveUnchanged++;
        continue;
      }
      const digests = [...candidate.sourceDigests];
      digests[index] = Object.freeze({ ...digests[index]!, digest: replacement });
      const updated = Object.freeze({ ...candidate, sourceDigests: Object.freeze(digests) });
      const next = await measure(updated, abortSignal);
      assertCurrent();
      const improved = next.sizes.findIndex((size, i) => size.inputTokens < measurement.sizes[i]!.inputTokens);
      if (improved < 0 || next.sizes.some((size, i) => size.inputTokens > measurement.sizes[i]!.inputTokens)) {
        consecutiveUnchanged++;
        continue;
      }
      consecutiveUnchanged = 0;
      traceDebug("runtime.context.compaction", "checkpoint.source_reduced", {
        requestId: params.request.requestId, scopeId: params.scopeId, sourceIndex: index,
        beforeInputTokens: measurement.sizes[improved]!.inputTokens, afterInputTokens: next.sizes[improved]!.inputTokens,
        availableInputTokens: next.sizes[improved]!.availableInputTokens,
      });
      candidate = updated;
      measurement = next;
      if (next.sizes.every(size => size.fits)) {
        if (missingEvidence.size) break;
        assertValidSemanticCompactionCheckpoint(candidate);
        return candidate;
      }
    }
    const excerpt = await fitCheckpointEvidenceExcerpts(candidate, (row, index, maximum) =>
      eligible.has(index) ? excerptCheckpointEvidence(missingEvidence.get(index) ?? row.digest, maximum) : row.digest, async updated => {
      assertCurrent();
      const next = await measure(updated, abortSignal);
      assertCurrent();
      return next.sizes.every((size, i) => size.fits && size.inputTokens <= rejectedSizes[i]!.inputTokens);
    });
    if (excerpt) {
      assertValidSemanticCompactionCheckpoint(excerpt);
      return excerpt;
    }
  }
  throw measurement.failure();
}

async function tightenSourceDigest(
  params: SemanticCompactionGenerationParams, candidate: SemanticCompactionCandidate,
  source: SemanticCompactionSource, index: number, targetCharacters: number,
  coveredSlice?: SemanticCompactionSourceSlice,
): Promise<{ digest: string | undefined } | undefined> {
  const [slot] = bindSemanticCompactionSourceSlots([source], index);
  const sourceKey = slot!.sourceKey;
  const content = readCoveredSource(params, source, coveredSlice);
  const format: ModelGatewayJsonSchemaFormat = {
    type: "json_schema", name: "context_compaction_source_digest", strict: true, calibrationInstructions: "omit",
    schema: { type: "object", properties: { [sourceKey]: { type: "string", minLength: 1 } },
      required: [sourceKey], additionalProperties: false },
  };
  const messages: ChatMessage[] = [
    { role: "system", content: [...MINIMAL_COMPACTION_EVIDENCE_REQUIREMENTS,
      ...executionObservationCoverageInstructions(params.binding.allowedConsumers),
      "Condense the supplied digest using its original evidence. Aim for targetCharacters and return only its source key. Keep the existing digest if it cannot be shortened faithfully.",
    ].join("\n") },
    { role: "user", content: JSON.stringify({ kind: "runtime_semantic_compaction_digest_repair_v1",
      currentRequest: params.request.prompt, ...projectPreservationObjective(params), targetCharacters,
      heldDigest: candidate.sourceDigests[index]!.digest, newSources: [
        { sourceKey, sourceRef: source.sourceRef, content },
      ],
    }) },
  ];
  const admission = await assessSemanticCompactionMessagesForAdmission(
    params.request, messages, format, params.boundSteeringVersion, "omit",
  );
  if (!admission.assessment.fits) return undefined;
  try {
    const digest = await invokeStructuredModelStep<string | undefined>({
      request: params.request, modelStep: CONTEXT_COMPACTION_MODEL_STEP, messages, format, contextRetention: "exact",
      configuredInstructionPolicy: "omit", boundSteeringVersion: params.boundSteeringVersion,
      timeoutReason: "context_compaction_timeout", invalidOutputReason: "invalid_context_compaction_output",
      parse: text => {
        let sourceDigests: unknown;
        try { sourceDigests = JSON.parse(text); } catch { return { ok: true, decision: undefined }; }
        const parsed = parseSemanticCompactionOutput(
          JSON.stringify({ continuation: candidate.continuation, sourceDigests }), [source], index, candidate.allowedConsumers,
        );
        const digest = parsed.ok ? parsed.sourceDigests[0]!.digest : undefined;
        return { ok: true, decision: digest && /[\p{L}\p{N}]/u.test(digest) ? digest : undefined };
      },
    });
    return { digest };
  } catch (error) {
    params.request.abortSignal.throwIfAborted();
    if (error instanceof ModelOutputIncompleteError) return { digest: undefined };
    throw error;
  }
}

function readCoveredSource(params: SemanticCompactionGenerationParams, source: SemanticCompactionSource,
  slice?: SemanticCompactionSourceSlice): string {
  const projected = projectOwnedCompactionSourceInput(source, params.projectSourceInput);
  if (slice?.sourceRef !== source.sourceRef) return projected.content;
  if (projected.sourceFingerprint !== slice.sourceFingerprint) throw new Error("context_compaction_source_slice_invalid");
  // The cumulative account may include every consumed byte and nothing beyond this fold.
  return Buffer.from(projected.content, "utf8").subarray(0, slice.range.endByteExclusive).toString("utf8");
}
