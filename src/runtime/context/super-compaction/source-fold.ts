import type { CompactionProgressObserver } from "../../model/context-compaction-progress.js";
import type { BoundRequestModelInvocationContext } from "../../request/contracts.js";
import type { SemanticCompactionSource } from "../semantic-compaction/contracts.js";
import { projectSemanticCompactionUtf8Boundaries } from "../semantic-compaction/chunking.js";
import { invokeSuperCompactionStageText } from "./model-call.js";
import { compactSuperWholeSourceIfItFits } from "./whole-source.js";
import { selectSuperCompactionWindow } from "./windows.js";
import {
  mergeSuperCompactionWindows,
  formatSuperSourceDigest,
  type SuperCompactionWindowDraft,
} from "./window-merge.js";

export async function foldSuperCompactionSource(params: {
  request: BoundRequestModelInvocationContext;
  onProgress?: CompactionProgressObserver;
  currentRequest: string;
  assignment: Readonly<Record<string, unknown>>;
  authority?: "prior_conversation" | "settled_evidence";
  source: SemanticCompactionSource;
  maxCharacters: number;
  allowTightDigestTarget?: true;
  allowIntermediateJoins?: true;
  boundSteeringVersion?: number;
  previousContinuation?: string;
  continuationMaxCharacters?: number;
}): Promise<Readonly<{ digest: string; continuation?: string }>> {
  const limits = {
    ...resolveSuperFoldLimits(params.maxCharacters, params.source, params.allowTightDigestTarget),
    continuation: params.continuationMaxCharacters,
  };
  const boundaries = projectSemanticCompactionUtf8Boundaries(
    params.source.content,
  );
  if (boundaries.length < 2) throw new Error("super_compaction_source_empty");
  const whole = await compactSuperWholeSourceIfItFits({
    ...params, boundaries, digestCharacters: limits.coverage + limits.content,
  });
  if (whole) return whole;
  const drafts: SuperCompactionWindowDraft[] = [];
  let startBoundaryIndex = 0;
  while (startBoundaryIndex < boundaries.length - 1) {
    // Every window starts from canonical input, never the preceding lossy draft.
    const selected = await selectSuperCompactionWindow({
      ...params,
      boundaries,
      startBoundaryIndex,
      limits,
    });
    const invocation = {
      request: params.request,
      baseMessages: selected.baseMessages,
      boundSteeringVersion: params.boundSteeringVersion,
    };
    params.onProgress?.({ step: "processing", completedBytes: boundaries[startBoundaryIndex]!.byteOffset, totalBytes: boundaries.at(-1)!.byteOffset });
    const coverage = await invokeSuperCompactionStageText({
      ...invocation,
      stage: "coverage",
      maxCharacters: limits.coverage,
    });
    const content = await invokeSuperCompactionStageText({
      ...invocation,
      stage: "content",
      maxCharacters: limits.content,
      derived: { coverage },
    });
    drafts.push(
      Object.freeze({
        range: Object.freeze({
          startByte: boundaries[startBoundaryIndex]!.byteOffset,
          endByteExclusive: boundaries[selected.endBoundaryIndex]!.byteOffset,
          totalBytes: boundaries.at(-1)!.byteOffset,
        }),
        coverage,
        content,
        baseMessages: selected.baseMessages,
      }),
    );
    startBoundaryIndex = selected.endBoundaryIndex;
    params.onProgress?.({ step: "processing", completedBytes: boundaries[startBoundaryIndex]!.byteOffset, totalBytes: boundaries.at(-1)!.byteOffset });
  }
  const merged = await mergeSuperCompactionWindows({ ...params, drafts });
  if (!hasContinuationAssignment(params.continuationMaxCharacters))
    return Object.freeze({ digest: merged.digest });
  const continuation = await invokeSuperCompactionStageText({
    request: params.request,
    stage: "continuation",
    baseMessages: merged.baseMessages,
    derived: merged.derived,
    maxCharacters: params.continuationMaxCharacters,
    boundSteeringVersion: params.boundSteeringVersion,
  });
  return Object.freeze({ digest: merged.digest, continuation });
}

function resolveSuperFoldLimits(maxCharacters: number, source: SemanticCompactionSource, allowTightDigestTarget?: true) {
  if (!Number.isSafeInteger(maxCharacters) || maxCharacters < (allowTightDigestTarget ? 2 : 256))
    throw new Error("super_compaction_digest_budget_too_small");
  const writable = maxCharacters >= 256 ? maxCharacters - 160 : Math.max(2, maxCharacters - superFoldedDigestHeader(source).length);
  const coverage = Math.min(400, Math.max(1, Math.floor(writable / 4)));
  return Object.freeze({ coverage, content: writable - coverage });
}

/** This provenance prefix survives even the shortest possible folded output. */
export function superFoldedDigestHeader(source: SemanticCompactionSource): string {
  const totalBytes = Buffer.byteLength(source.content);
  return formatSuperSourceDigest({ startByte: 0, endByteExclusive: totalBytes, totalBytes }, "");
}

function hasContinuationAssignment(limit: number | undefined): limit is number {
  return limit !== undefined;
}
