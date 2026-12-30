import type { ChatMessage } from "../../../model-gateway/types.js";
import type { BoundRequestModelInvocationContext } from "../../request/contracts.js";
import { createSemanticCompactionSourceSlice } from "../semantic-compaction/chunking.js";
import type { SemanticCompactionSource } from "../semantic-compaction/contracts.js";
import type { SemanticCompactionUtf8Boundary } from "../semantic-compaction/chunking.js";
import { createSuperCompactionCapsule } from "./capsule.js";
import { doesSuperCompactionPipelineFit } from "./model-call.js";

export async function selectSuperCompactionWindow(params: {
  request: BoundRequestModelInvocationContext;
  currentRequest: string;
  assignment: Readonly<Record<string, unknown>>;
  authority?: "prior_conversation" | "settled_evidence";
  source: SemanticCompactionSource;
  boundaries: readonly SemanticCompactionUtf8Boundary[];
  startBoundaryIndex: number;
  previousContinuation?: string;
  limits: Readonly<{
    coverage: number;
    content: number;
    continuation?: number;
  }>;
}): Promise<
  Readonly<{ endBoundaryIndex: number; baseMessages: readonly ChatMessage[] }>
> {
  let low = params.startBoundaryIndex + 1;
  let high = params.boundaries.length - 1;
  const maximum = await admitWindow(high);
  if (maximum) return maximum;
  high -= 1;
  let selected:
    | Readonly<{
        endBoundaryIndex: number;
        baseMessages: readonly ChatMessage[];
      }>
    | undefined;
  while (low <= high) {
    params.request.abortSignal.throwIfAborted();
    const endBoundaryIndex = Math.floor((low + high) / 2);
    const candidate = await admitWindow(endBoundaryIndex);
    if (!candidate) {
      high = endBoundaryIndex - 1;
      continue;
    }
    selected = candidate;
    low = endBoundaryIndex + 1;
  }
  if (!selected) throw new SuperCompactionInputBudgetExceededError();
  // When two windows suffice, avoid mixing evidence across a section boundary.
  // Both sides must fit the full pipeline, even for non-monotone token counts.
  const last = params.boundaries.length - 1;
  const split = sectionBreak(params.source.content, params.boundaries, params.startBoundaryIndex, selected.endBoundaryIndex);
  if (split !== undefined) {
    const first = await admitWindow(split);
    if (first && await admitWindow(last, split)) return first;
  }
  // A smaller slice can still cost more tokens after serialization.
  const lineEnd = nearbyLineEnd(params.source.content, params.boundaries, params.startBoundaryIndex, selected.endBoundaryIndex);
  if (lineEnd !== selected.endBoundaryIndex) return (await admitWindow(lineEnd)) ?? selected;
  return selected;

  async function admitWindow(endBoundaryIndex: number, startBoundaryIndex = params.startBoundaryIndex) {
    params.request.abortSignal.throwIfAborted();
    const sourceSlice = createSemanticCompactionSourceSlice({
      source: params.source,
      boundaries: params.boundaries,
      startBoundaryIndex,
      endBoundaryIndex,
    });
    const baseMessages = createSuperCompactionCapsule({
      currentRequest: params.currentRequest,
      assignment: params.assignment,
      authority: params.authority,
      sourceSlice,
      previousContinuation: params.previousContinuation,
    });
    const fits = await doesSuperCompactionPipelineFit({
      request: params.request,
      baseMessages,
      limits: params.limits,
    });
    if (!fits) return undefined;
    return Object.freeze({ endBoundaryIndex, baseMessages });
  }
}

/** Keep records together when a line break is close to the measured cut.
 * Inspect at most the last 1/32 of the window so long lines always make progress.
 * Tool results may carry JSON-escaped text. No source bytes are rewritten. */
function nearbyLineEnd(
  content: string, boundaries: readonly SemanticCompactionUtf8Boundary[], start: number, end: number,
): number {
  const first = end - Math.floor((end - start) / 32);
  for (let index = end; index >= first; index--) {
    if (afterLineBreak(content, boundaries[index]!.codeUnitIndex)) return index;
  }
  return end;
}

function afterLineBreak(content: string, index: number): boolean {
  if (content[index - 1] === "\n") return true;
  if (content[index - 1] !== "n" || content[index - 2] !== "\\") return false;
  let backslashes = 1;
  while (content[index - backslashes - 2] === "\\") backslashes++;
  return backslashes % 2 === 1;
}

/** Prefer a Markdown heading near the middle, including in serialized text.
 * Skip the search if the remaining suffix already exceeds the admitted span. */
function sectionBreak(
  content: string, boundaries: readonly SemanticCompactionUtf8Boundary[], start: number, end: number,
): number | undefined {
  const last = boundaries.length - 1;
  const middle = (start + last) / 2;
  const earliest = last - (end - start);
  let best: number | undefined;
  for (let i = earliest; i <= end; i++) {
    const offset = boundaries[i]!.codeUnitIndex;
    if (content[offset] !== "#" || !afterLineBreak(content, offset)) continue;
    if (!/^#{1,6}[ \t]/.test(content.slice(offset, offset + 7))) continue;
    if (best === undefined || Math.abs(i - middle) < Math.abs(best - middle)) best = i;
    if (i >= middle) break;
  }
  return best;
}

export class SuperCompactionInputBudgetExceededError extends Error {
  constructor() { super("super_compaction_input_exceeds_budget"); }
}
