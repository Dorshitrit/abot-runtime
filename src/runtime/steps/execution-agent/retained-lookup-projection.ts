import type { ChatMessage, ModelTokenEstimationConfig } from "../../../model-gateway/types.js";
import { estimateMessageTokens } from "../../context/token-estimator.js";
import { countResultLines, safeLineTextBoundary } from "./retained-result-lines.js";
import type { OptionalProviderContextProjection } from "../../model/context-compaction-contracts.js";
import type { RetainedLookupResult } from "./result-range-source.js";

/** Admission keeps a newest-first prefix. Only a newer reply can therefore cover an older one.
 * Compare delivered lines, since two requests with different ends can hit the same token limit.
 * Search results stay atomic and the original replies remain available for a later selection.
 */
export function distinctLookupMessages(newestFirst: readonly ChatMessage[]): readonly ChatMessage[] {
  if (newestFirst.length < 2) return newestFirst;
  const seen = new Map<string, Map<number, string>>();
  return newestFirst.flatMap(message => {
    const lookup = JSON.parse(message.content) as RetainedLookupResult;
    if (lookup.status !== "read") return [message];
    const channel = `${lookup.resultRef}:${lookup.field}`;
    const covered = seen.get(channel) ?? new Map<number, string>();
    seen.set(channel, covered);
    const lines = lookup.text.split(/(?<=\n)/u);
    const fragments: ChatMessage[] = [];
    let start = 0;
    const keep = (end: number) => {
      if (end <= start) return;
      fragments.push({ role: "user", content: JSON.stringify({
        ...lookup, startLine: lookup.startLine + start, endLine: lookup.startLine + end - 1,
        text: lines.slice(start, end).join(""), truncated: true,
      }) });
    };
    for (const [offset, line] of lines.entries()) {
      const number = lookup.startLine + offset;
      // A single long line can be clipped mid-line. Equal offsets alone do not prove coverage.
      if (covered.get(number) === line) {
        keep(offset);
        start = offset + 1;
      } else covered.set(number, line);
    }
    if (!start) return [message];
    keep(lines.length);
    return fragments;
  });
}

/** The boundary measures the full provider envelope. Prefer recent findings before optional summary rows. */
export function includeEarlierLookupEvidence(
  messages: readonly ChatMessage[], newestFirst: readonly ChatMessage[], other: OptionalProviderContextProjection | undefined,
  budget: { availableInputTokens: number; tokenEstimation?: ModelTokenEstimationConfig },
  before?: ChatMessage,
): OptionalProviderContextProjection | undefined {
  if (!newestFirst.length) return other;
  let remaining = budget.availableInputTokens;
  let candidates = 0;
  for (const finding of newestFirst) {
    remaining -= estimateMessageTokens(finding, budget.tokenEstimation);
    if (remaining < 0) break;
    candidates++;
  }
  return {
    rowCount: candidates + (other?.rowCount ?? 0),
    maximumEvidenceCharacters: other?.maximumEvidenceCharacters,
    render(rows, characters) {
      const visible = Math.min(rows, candidates);
      const base = other?.render(rows - visible, characters) ?? messages;
      const selected = newestFirst.slice(0, visible).reverse();
      if (visible < newestFirst.length) selected.push({ role: "user", content: JSON.stringify({
        kind: "runtime_retained_result_coverage_v1", authority: "canonical_role_call_ledger",
        omittedLookupCount: newestFirst.length - visible, reason: "input_budget",
      }) });
      const index = before ? base.indexOf(before) : -1;
      if (index < 0) return [...base, ...selected];
      return [...base.slice(0, index), ...selected, ...base.slice(index)];
    },
  };
}

/** The writer may have a different tokenizer and context window. Its measured envelope decides what fits.
 * The newest lookup takes priority, followed by earlier evidence and summaries. Only line text can be
 * shortened. A search is atomic because hiding a match can change the meaning of a negative result.
 */
export function admitLatestLookupToResponse(
  messages: readonly ChatMessage[], latest: ChatMessage | undefined, prior?: OptionalProviderContextProjection,
): OptionalProviderContextProjection | undefined {
  if (!latest) return prior;
  // Only a capsule minted by the request-local lookup owner reaches this projection.
  const lookup = JSON.parse(latest.content) as { status: "read"; text: string; startLine: number } | { status: "searched" };
  const text: string = lookup.status === "read" ? lookup.text : "";
  // At most six binary-search probes for a line excerpt alone, regardless of its length.
  const stride = Math.max(1, Math.ceil(text.length / 64));
  const full = Math.max(1, Math.ceil(text.length / stride));
  const renderLatest = (units: number): ChatMessage => {
    if (units >= full) return latest;
    const end = safeLineTextBoundary(text, units * stride);
    if (end <= 0 || lookup.status !== "read") return { role: "user", content: JSON.stringify({
      kind: "runtime_retained_result_coverage_v1", authority: "canonical_role_call_ledger",
      omittedLookupCount: 1, reason: "response_input_budget",
    }) };
    const prefix = text.slice(0, end);
    return { role: "user", content: JSON.stringify({ ...lookup, text: prefix, truncated: true,
      endLine: lookup.startLine + countResultLines(prefix) - 1 }) };
  };
  return {
    rowCount: full + (prior?.rowCount ?? 0),
    render(units) {
      const base = prior?.render(Math.max(0, units - full)) ?? messages;
      return [...base, renderLatest(units)];
    },
  };
}
