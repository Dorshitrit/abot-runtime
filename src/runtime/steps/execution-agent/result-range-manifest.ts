import type { ChatMessage, ModelTokenEstimationConfig } from "../../../model-gateway/types.js";
import { excerptCheckpointEvidence } from "../../context/semantic-compaction/checkpoint-excerpt.js";
import { estimateMessageTokens, estimateTextTokens } from "../../context/token-estimator.js";
import { READ_RESULT_LINES_ACTION, SEARCH_RESULT_TEXT_ACTION } from "./result-range-contract.js";
import type { RetainedResultRange } from "./result-range-source.js";

type ManifestRow = Pick<RetainedResultRange, "resultRef" | "channels">
  & { sourceId?: string }
  & Partial<Pick<RetainedResultRange, "executionId" | "capabilityId">>;

type Manifest = Readonly<{ message: ChatMessage; hidesSources: boolean }>;
type ManifestBinding = Readonly<{
  sourcesByRef: ReadonlyMap<string, RetainedResultRange>;
  executionIds: ReadonlySet<string>;
  visibleExecutionIds: readonly string[];
  visibleRefs: readonly string[];
  limit: number;
  tokenEstimation?: ModelTokenEstimationConfig;
}>;

// Only a catalog issued for the active ledger can displace checkpoint digests.
// Identical JSON copied from a tool or from conversation history carries no binding.
const bindings = new WeakMap<ChatMessage, ManifestBinding>();

function manifest(sources: readonly ManifestRow[], total: number, compact = false): Manifest {
  const omitted = total - sources.length;
  const message = Object.freeze({ role: "user" as const, content: JSON.stringify({
    kind: "runtime_retained_result_ranges_v1", authority: "canonical_role_call_ledger",
    presenceEffect: "evidence_availability_only",
    searchAction: SEARCH_RESULT_TEXT_ACTION,
    ...(!compact ? {
      action: READ_RESULT_LINES_ACTION,
      use: "Search for literal text in all retained outputs, including omitted sources. Read exact lines by resultRef and field; startLine and endLine are zero-based and inclusive.",
    } : {}),
    ...(omitted ? { omittedSourceCount: omitted } : {}), sources,
  }) });
  return { message, hidesSources: omitted > 0 };
}

/** The current catalog favors selected sources. Literal search also reaches every undisplayed receipt. */
export function buildRetainedRangeManifest(
  sources: readonly RetainedResultRange[], availableInputTokens: number,
  tokenEstimation?: ModelTokenEstimationConfig, preferredRefs: readonly string[] = [],
  { digestSources = sources, sourceIds }: {
    digestSources?: readonly RetainedResultRange[];
    sourceIds?: ReadonlyMap<string, string>;
  } = {},
): Manifest | undefined {
  if (!sources.length) return undefined;
  const limit = Math.min(1_024, Math.floor(availableInputTokens / 8));
  const fits = (candidate: Manifest) => estimateMessageTokens(candidate.message, tokenEstimation) <= limit;
  const sourcesByRef = new Map(sources.map(source => [source.resultRef, source]));
  const order = new Set([...preferredRefs, ...Array.from(sourcesByRef.keys()).reverse()]);
  const rows: ManifestRow[] = [];
  let accepted = manifest(rows, sources.length);
  // A small window can still expose the search action when even one source label cannot fit.
  const compact = !fits(accepted);
  if (compact) accepted = manifest(rows, sources.length, true);
  if (!fits(accepted)) return undefined;
  for (const ref of order) {
    const source = sourcesByRef.get(ref);
    if (!source) continue;
    const minimal = { resultRef: ref, channels: source.channels };
    const sourceId = sourceIds?.get(source.executionId);
    const choices: ManifestRow[] = sourceId
      ? [{ ...minimal, sourceId }, minimal]
      : [source, { ...minimal, executionId: source.executionId }, minimal];
    const row = choices.find(choice => fits(manifest([...rows, choice], sources.length, compact)));
    if (!row) break;
    rows.push(row);
    accepted = manifest(rows, sources.length, compact);
  }
  if (accepted.hidesSources) {
    bindings.set(accepted.message, { sourcesByRef,
      executionIds: new Set(digestSources.map(source => source.executionId)),
      visibleExecutionIds: rows.map(row => sourcesByRef.get(row.resultRef)!.executionId),
      visibleRefs: rows.map(row => row.resultRef), limit, tokenEstimation,
    });
  }
  return accepted;
}

/** Optional rows compete for the actual provider envelope. Search stays accessible at the floor. */
export function planRetainedIndexRows(catalog: ChatMessage, displayed: ChatMessage = catalog) {
  const bound = bindings.get(catalog);
  if (!bound) return;
  const record = JSON.parse(displayed.content) as { sources: readonly ManifestRow[] };
  const total = bound.sourcesByRef.size;
  const floor = manifest([], total, true).message;
  return {
    rowCount: record.sources.length,
    render(count: number): ChatMessage {
      if (count <= 0) return floor;
      if (count >= record.sources.length) return displayed;
      return { role: "user", content: JSON.stringify({ ...record,
        omittedSourceCount: total - count, sources: record.sources.slice(0, count),
      }) };
    },
  };
}

/** Only these receipts may take over the presentation of their checkpoint digests. */
export function retainedRangeManifestExecutionIds(message: ChatMessage): ReadonlySet<string> | undefined {
  return bindings.get(message)?.executionIds;
}

export function retainedRangeManifestSources(message: ChatMessage): Iterable<RetainedResultRange> | undefined {
  return bindings.get(message)?.sourcesByRef.values();
}

function digestFields(digest: string, maximumCharacters: number) {
  if (digest.length <= maximumCharacters) return { digest };
  const excerpt = excerptCheckpointEvidence(digest, maximumCharacters);
  // A digest can consist of a single indivisible identifier. Preserve its receipt
  // and report the omission instead of showing a partial ID as evidence.
  return excerpt.length <= maximumCharacters ? { digestExcerpt: excerpt } : { digestOmitted: true };
}

/** Attach checkpoint summaries only to the same advertised source identities. */
export function projectRetainedRangeDigests(
  message: ChatMessage, digestsByExecutionId: ReadonlyMap<string, string>, passive = false,
): ChatMessage | undefined {
  const bound = bindings.get(message);
  if (!bound) return undefined;
  const original = JSON.parse(message.content) as { sources: ManifestRow[] };
  const digests = bound.visibleExecutionIds.map((id, index) => {
    const digest = digestsByExecutionId.get(id);
    return !passive && original.sources[index]?.sourceId === digest ? undefined : digest;
  });
  const header = passive ? {
    kind: "runtime_retained_result_summaries_v1", authority: "canonical_role_call_ledger",
    presenceEffect: "passive_evidence_only",
  } : original;
  if (digests.every(digest => digest === undefined)) {
    if (!passive) return message;
    if (![...digestsByExecutionId.keys()].some(id => bound.executionIds.has(id))) return undefined;
    // Other ledger receipts may have checkpoint summaries even if the visible sources are still raw.
    const receipt: ChatMessage = { role: "user", content: JSON.stringify({ ...header, omittedSummaries: true, sources: [] }) };
    return estimateMessageTokens(receipt, bound.tokenEstimation) <= 2 * bound.limit ? receipt : undefined;
  }
  const render = (maximumCharacters: number): ChatMessage => {
    const sources = original.sources.flatMap((row, index) => {
      const digest = digests[index];
      if (digest === undefined) return passive ? [] : [row];
      return [{ ...row, ...digestFields(digest, maximumCharacters) }];
    });
    return { role: "user", content: JSON.stringify({
      ...header, digestScope: "partial_checkpoint_evidence_not_exact_output", sources,
    }) };
  };
  const fits = (candidate: ChatMessage) =>
    estimateMessageTokens(candidate, bound.tokenEstimation) <= 2 * bound.limit;
  let high = Math.max(...digests.map(digest => digest?.length ?? 0));
  const full = render(high);
  if (fits(full)) return full;
  let low = 0;
  let best = render(low);
  if (!fits(best)) return undefined;
  while (high - low > 1) {
    const cap = Math.floor((low + high) / 2);
    const candidate = render(cap);
    if (fits(candidate)) {
      best = candidate;
      low = cap;
    } else {
      high = cap;
    }
  }
  return best;
}

type ResponseBudget = Readonly<{ availableInputTokens: number; tokenEstimation?: ModelTokenEstimationConfig }>;
type SummaryRow = Readonly<{ resultRef: string; executionId?: string }> & ReturnType<typeof digestFields>;

/** The writer needs the source identity and summary. Channel metadata belongs to the decision. */
function responseSummaryRow(source: RetainedResultRange, digest: string, budget: ResponseBudget): SummaryRow {
  const limit = Math.min(2_048, Math.floor(budget.availableInputTokens / 4));
  const identity = { resultRef: source.resultRef,
    ...(source.executionId.length <= 256 ? { executionId: source.executionId } : {}) };
  let cap = digest.length;
  let row: SummaryRow = { ...identity, digest };
  while (cap > 0 && estimateTextTokens(JSON.stringify(row), budget.tokenEstimation) > limit) {
    cap = Math.floor(cap / 2);
    row = { ...identity, ...digestFields(digest, cap) };
  }
  return row;
}

/** Admit summaries across the complete canonical set, starting with the deliberately selected receipts. */
export function planRetainedResponseSummaries(
  message: ChatMessage, digestsByExecutionId: ReadonlyMap<string, string>, preferredRefs: readonly string[],
  budget: ResponseBudget,
): { rowCount: number; render: (additionalRows: number) => ChatMessage } | undefined {
  const bound = bindings.get(message);
  if (!bound) return undefined;
  const order = new Set([...preferredRefs, ...bound.visibleRefs,
    ...Array.from(bound.sourcesByRef.keys()).reverse()]);
  const sources = [...order].flatMap(ref => {
    const source = bound.sourcesByRef.get(ref);
    return source && digestsByExecutionId.has(source.executionId) ? [source] : [];
  });
  if (!sources.length) return undefined;

  const rows: SummaryRow[] = [];
  const render = (count: number): ChatMessage => {
    const retained = Math.max(0, Math.min(Math.trunc(count), rows.length));
    const omitted = sources.length - retained;
    return { role: "user", content: JSON.stringify({
      kind: "runtime_retained_result_summaries_v1", authority: "canonical_role_call_ledger",
      presenceEffect: "passive_evidence_only", digestScope: "partial_checkpoint_evidence_not_exact_output",
      ...(omitted ? { omittedSummaryCount: omitted } : {}), sources: rows.slice(0, retained),
    }) };
  };
  let upperBound = estimateMessageTokens(render(0), budget.tokenEstimation);
  if (upperBound > budget.availableInputTokens) return undefined;
  for (const source of sources) {
    const row = responseSummaryRow(source, digestsByExecutionId.get(source.executionId)!, budget);
    rows.push(row);
    // Individually rounded JSON fragments form an upper bound. At the boundary measure the
    // complete message so rounding never discards a whole receipt which actually fits.
    upperBound += estimateTextTokens("," + JSON.stringify(row), budget.tokenEstimation);
    if (upperBound > budget.availableInputTokens &&
        estimateMessageTokens(render(rows.length), budget.tokenEstimation) > budget.availableInputTokens) {
      rows.pop();
      break;
    }
  }
  return { rowCount: rows.length, render };
}
