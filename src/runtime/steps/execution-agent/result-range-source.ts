import { isActiveExecutionAgent } from "./evidence-lifecycle.js";
import type { SavedControlText } from "./compacted-control-text.js";
import { createHash } from "node:crypto";
import { readExecutionResultTextFields, type ExecutionResultTextField } from "../../context/execution-result-window.js";
import { estimateTextTokens } from "../../context/token-estimator.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import type { RequestToolResult } from "../../context/request-tool-results.js";
import type { ExecutionResultBudget } from "./capability-result-budget.js";
import { isRetainedTextSearchQuery, type ExecutionResultLineSelection, type ExecutionResultSearchSelection } from "./result-range-contract.js";
import { countResultLines, findResultLines, neighboringLine, readResultLines, type LocatedLineMatch, type ResultLineMatch } from "./retained-result-lines.js";

type RetainedChannel = Readonly<{ field: ExecutionResultTextField; shown: number; total: number; lineCount?: number }>;
export type RetainedResultRange = Readonly<{
  resultRef: string;
  executionId: string;
  capabilityId: string;
  channels: readonly RetainedChannel[];
}>;
type ResultIdentity = Readonly<{ resultRef: string; executionId?: string; capabilityId?: string }>;
type SearchOrigin = ResultIdentity & { queryIndexes?: number[]; source?: string };
type SearchMatch = SearchOrigin & ResultLineMatch & { field: ExecutionResultTextField; before?: string; after?: string };
type MatchGroup = Pick<SearchMatch, "resultRef" | "source" | "field"> & {
  lines: (Pick<SearchMatch, "line" | "text" | "queryIndexes" | "before" | "after"> & { truncated?: true })[];
};
type SourceMatch = SearchOrigin & { channels: readonly RetainedChannel[] };
type Coverage = "none" | "complete" | "partial";
export type RetainedLookupResult =
  | Readonly<{ status: "unavailable" | "invalid_range"; totalLines?: number }>
  | Readonly<ResultIdentity & { status: "read"; field: ExecutionResultTextField; startLine: number;
      endLine: number; totalLines: number; text: string; truncated: boolean }>
  | Readonly<{ status: "searched"; matches: readonly (SearchMatch | MatchGroup)[]; sources: readonly SourceMatch[]; truncated: boolean;
      outputCoverage?: readonly Coverage[] }>;

type ResultSource = Pick<RoleCapabilityExecution, "exactResult" | "capabilityId" | "references">;
type Receipt = { source: RetainedResultRange; execution: ResultSource; control?: SavedControlText };

function receiptFields(receipt: Receipt) {
  return receipt.control ? [receipt.control] : readExecutionResultTextFields(receipt.execution.exactResult);
}

export function resultSourceTarget(row: ResultSource) {
  const result = row.exactResult;
  const action = result?.kind === "registered_tool_execution_result_v1"
    ? result.result.actions?.find(action => action.target) : undefined;
  return action?.target?.trim() || row.references?.[0]?.target || row.capabilityId;
}

/** Omit a shared directory only when the remaining names still identify each target. */
export function resultSourceLabels(targets: readonly string[]) {
  const folder = targets[0]?.match(/^.*[\\/]/u)?.[0];
  const prefix = folder && targets.every(target => target.startsWith(folder) && target !== folder) ? folder.length : 0;
  return (target: string) => {
    const name = target.slice(prefix);
    return name.length > 160 ? "…" + name.slice(-159) : name;
  };
}

export function resultRefFor(requestId: string, execution: Pick<RoleCapabilityExecution, "callId" | "executionId">): string {
  const binding = JSON.stringify([requestId, execution.callId, execution.executionId]);
  return "result-" + createHash("sha256").update(binding).digest("base64url").slice(0, 16);
}

function compactedChannels(exact: RoleCapabilityExecution["exactResult"]): readonly RetainedChannel[] {
  return readExecutionResultTextFields(exact)
    .filter(({ text }) => text.length > 0)
    .map(({ field, text }) => ({ field, shown: 0, total: text.length, lineCount: countResultLines(text) }));
}

function retainedRange(
  requestId: string, execution: Pick<RoleCapabilityExecution, "callId" | "executionId" | "capabilityId">,
  channels: readonly RetainedChannel[],
): RetainedResultRange {
  return { resultRef: resultRefFor(requestId, execution), executionId: execution.executionId,
    capabilityId: execution.capabilityId, channels };
}

type SelectedResult = Pick<RequestToolResult, "callId" | "executionId" | "capabilityId" | "adapterResult" | "references">;

/** Callers bind the selected executions. Only the original records supply searchable text. */
export function createSelectedResultLookup(
  requestId: string, verified: readonly SelectedResult[], budget: ExecutionResultBudget,
  controls?: ReadonlyMap<string, readonly SavedControlText[]>,
) {
  const receipts: Receipt[] = [];
  for (const row of verified) {
    if (!row.adapterResult) continue;
    const channels = compactedChannels(row.adapterResult);
    const execution = { exactResult: row.adapterResult, capabilityId: row.capabilityId, references: row.references };
    if (channels.length) receipts.push({ source: retainedRange(requestId, row, channels), execution });
    for (const control of controls?.get(row.executionId) ?? []) {
      const channel = { field: control.field, shown: 0, total: control.text.length, lineCount: control.lineCount };
      receipts.push({ execution, control, source: {
        resultRef: control.resultRef, executionId: row.executionId, capabilityId: row.capabilityId, channels: [channel],
      } });
    }
  }
  if (!receipts.length) return;
  return {
    sources: () => receipts.map(({ source, control }) => ({
      executionId: source.executionId, resultRef: source.resultRef,
      ...(control ? { input: control.name } : {}),
      fields: source.channels.map(({ field, lineCount }) => ({ field, lineCount })),
    })),
    search: (selection: ExecutionResultSearchSelection) => searchReceipts(receipts, budget, selection),
    read: (selection: ExecutionResultLineSelection) => readReceiptLines(receipts, budget, selection),
  };
}

function* retainedExecutions(
  head: RoleCallLedgerHead, call: RoleCallFrame, compacted?: ReadonlySet<string>,
) {
  if (!compacted?.size || !isActiveExecutionAgent(head, call)) return;
  for (const execution of head.state.capabilityExecutions) {
    if (execution.callId !== call.callId || execution.status !== "settled" || !compacted.has(execution.executionId)) continue;
    const channels = compactedChannels(execution.exactResult);
    if (channels.length) yield { execution, source: retainedRange(head.state.requestId, execution, channels) };
  }
}

export function listRetainedResultRanges(
  head: RoleCallLedgerHead, call: RoleCallFrame, compacted: ReadonlySet<string>,
): readonly RetainedResultRange[] {
  return Array.from(retainedExecutions(head, call, compacted), row => row.source);
}

function displayIdentity(source: RetainedResultRange): ResultIdentity {
  // The fixed-length resultRef always resolves the receipt, even for an unusually long plugin ID.
  return { resultRef: source.resultRef,
    ...(source.executionId.length <= 96 ? { executionId: source.executionId } : {}),
    ...(source.capabilityId.length <= 96 ? { capabilityId: source.capabilityId } : {}) };
}

export function readRetainedResultLines(
  head: RoleCallLedgerHead, call: RoleCallFrame, budget: ExecutionResultBudget, selection: ExecutionResultLineSelection,
  compacted?: ReadonlySet<string>, sharedChannels = 1,
): RetainedLookupResult {
  return readReceiptLines(retainedExecutions(head, call, compacted), budget, selection, sharedChannels);
}

function readReceiptLines(
  receipts: Iterable<Receipt>, budget: ExecutionResultBudget, selection: ExecutionResultLineSelection, sharedChannels = 1,
): RetainedLookupResult {
  for (const receipt of receipts) {
    const { source } = receipt;
    if (source.resultRef !== selection.resultRef) continue;
    const field = receiptFields(receipt).find(row => row.field === selection.field);
    if (!field) break;
    // Budget the whole read, including its identity and the decision message that carries the selection.
    // A line range can use up to one eighth of the model window; no fixed character or line count is imposed.
    const identity = displayIdentity(source);
    const metadata = { ...identity, field: field.field, status: "read", startLine: selection.startLine,
      endLine: selection.endLine, totalLines: field.text.length, truncated: false, text: "" };
    const headerTokens = estimateTextTokens(JSON.stringify(metadata), budget.tokenEstimation);
    const lookupAllowance = Math.floor(Math.min(4_096, budget.tokens / 4) / sharedChannels);
    const contentTokens = lookupAllowance - headerTokens - LOOKUP_ENVELOPE_RESERVE;
    const lines = readResultLines(field.text, selection.startLine, selection.endLine, { ...budget, tokens: contentTokens });
    if (lines.status !== "read") return lines;
    return { ...identity, field: field.field, ...lines };
  }
  return { status: "unavailable" };
}

// Selection, authority and role metadata surround the result on the model wire.
const LOOKUP_ENVELOPE_RESERVE = 128;
const MAX_SEARCH_ROWS = 8;

type Hit = {
  receipt: Receipt; field: ExecutionResultTextField; body: string; match: LocatedLineMatch; queryIndexes: number[];
};

/** Keep distinct receipts ahead of repeated lines, with a bounded queue per literal. */
function collectHits(receipts: Receipt[], term: string, indexes: number[], budget: ExecutionResultBudget) {
  const first: Hit[] = [], rest: Hit[] = [], repeated: Hit[] = [];
  let omitted = false;
  for (const receipt of receipts) {
    let seen = false;
    fields: for (const { field, text } of receiptFields(receipt)) {
      for (const fragments of findResultLines(text, term, budget)) {
        let queue = seen ? rest : first;
        for (const match of fragments) {
          if (queue.length >= MAX_SEARCH_ROWS || !match.text.includes(term)) {
            omitted = true;
            if (queue === repeated) break;
            break fields;
          }
          queue.push({ receipt, field, body: text, match, queryIndexes: [...indexes] });
          seen = true;
          queue = repeated;
        }
      }
    }
  }
  return { hits: [...first, ...rest, ...repeated], omitted };
}

/** Coalesce by position, never by text across different sources. Distant hits on a long line stay distinct. */
function combineHits(queues: Hit[][]) {
  const hits: Hit[] = [];
  for (let rank = 0; rank < Math.max(...queues.map(queue => queue.length)); rank++) {
    for (const queue of queues) {
      const hit = queue[rank];
      if (!hit) continue;
      let { start } = hit.match;
      let end = start + hit.match.text.length;
      let position = hits.length;
      for (let i = hits.length - 1; i >= 0; i--) {
        const prior = hits[i]!;
        if (prior.receipt !== hit.receipt || prior.field !== hit.field || prior.match.line !== hit.match.line ||
            prior.match.start > end || prior.match.start + prior.match.text.length < start) continue;
        const left = Math.min(start, prior.match.start);
        const right = Math.max(end, prior.match.start + prior.match.text.length);
        // Avoid an unbounded chain of repeated hits. A complete line can be shown once.
        if ((left > hit.match.lineStart || right < hit.match.contentEnd) &&
            hit.queryIndexes.some(index => prior.queryIndexes.includes(index))) continue;
        start = left;
        end = right;
        hit.queryIndexes.push(...prior.queryIndexes);
        hits.splice(i, 1);
        position = i;
      }
      if (start !== hit.match.start || end !== start + hit.match.text.length) {
        hit.match = { ...hit.match, start, text: hit.body.slice(start, end),
          truncated: start > hit.match.lineStart || end < hit.match.contentEnd };
      }
      hit.queryIndexes = [...new Set(hit.queryIndexes)].sort((a, b) => a - b);
      hits.splice(position, 0, hit);
    }
  }
  return hits;
}

function groupMatches(rows: SearchMatch[]) {
  const groups = new Map<string, MatchGroup>();
  for (const { resultRef, source, field, line, queryIndexes, text, truncated, before, after } of rows) {
    const key = resultRef + ":" + field;
    const group = groups.get(key) ?? { resultRef, field, source, lines: [] };
    group.lines.push({ line, queryIndexes, text, ...(truncated && { truncated }), before, after });
    groups.set(key, group);
  }
  return [...groups.values()];
}

function addNeighbors(selected: Map<SearchMatch, Hit>, terms: readonly string[], fits: () => boolean) {
  const key = (row: SearchMatch, line: number) => [row.resultRef, row.field, line].join(":");
  const shown = new Set([...selected.keys()].map(row => key(row, row.line)));
  for (const side of ["before", "after"] as const) {
    for (const [row, hit] of selected) {
      const neighbor = key(row, row.line + (side === "before" ? -1 : 1));
      if (shown.has(neighbor)) continue;
      const text = neighboringLine(hit.body, hit.match, side);
      if (!text || terms.some(term => text.includes(term))) continue;
      row[side] = text;
      if (fits()) shown.add(neighbor);
      else delete row[side];
    }
  }
}

export function searchRetainedResultText(
  head: RoleCallLedgerHead, call: RoleCallFrame, budget: ExecutionResultBudget, selection: ExecutionResultSearchSelection,
  compacted?: ReadonlySet<string>,
): RetainedLookupResult {
  if (!isActiveExecutionAgent(head, call)) return { status: "unavailable" };
  return searchReceipts(retainedExecutions(head, call, compacted), budget, selection);
}

function searchReceipts(
  rows: Iterable<Receipt>, budget: ExecutionResultBudget, selection: ExecutionResultSearchSelection,
): RetainedLookupResult {
  if (!isRetainedTextSearchQuery(selection.query)) return { status: "unavailable" };
  const receipts = [...rows];
  const grouped = typeof selection.query !== "string";
  const terms = typeof selection.query === "string" ? [selection.query] : selection.query;
  const label = resultSourceLabels(receipts.map(row => resultSourceTarget(row.execution)));
  const origin = (receipt: Receipt, queryIndexes: number[]) => grouped
    ? { resultRef: receipt.source.resultRef, source: receipt.control?.name ?? label(resultSourceTarget(receipt.execution)), queryIndexes }
    : displayIdentity(receipt.source);
  const coverage: Coverage[] = terms.map(() => "none");
  const queues = [...new Set(terms)].map(term => {
    const indexes = terms.flatMap((value, i) => value === term ? [i] : []);
    const { hits, omitted } = collectHits(receipts, term, indexes, budget);
    for (const i of indexes) coverage[i] = omitted || hits.length > MAX_SEARCH_ROWS ? "partial" : hits.length ? "complete" : "none";
    return hits;
  });
  const result = { status: "searched" as const, matches: [] as SearchMatch[], sources: [] as SourceMatch[],
    ...(grouped ? { outputCoverage: coverage } : {}), truncated: coverage.includes("partial") };
  const display = () => grouped ? { ...result, matches: groupMatches(result.matches) } : result;
  const fits = () => estimateTextTokens(JSON.stringify(display()), budget.tokenEstimation) <= Math.min(840, budget.tokens);
  function admit<T>(rows: T[], value: T) {
    if (result.matches.length + result.sources.length < MAX_SEARCH_ROWS) {
      rows.push(value);
      if (fits()) return true;
      rows.pop();
    }
    result.truncated = true;
    return false;
  }
  for (const receipt of receipts) {
    const { resultRef, executionId, capabilityId, channels } = receipt.source;
    const indexes = terms.flatMap((term, i) => [resultRef, executionId, capabilityId].includes(term) ? [i] : []);
    if (indexes.length) admit(result.sources, { ...origin(receipt, indexes), channels });
  }
  const selected = new Map<SearchMatch, Hit>();
  for (const hit of combineHits(queues)) {
    const { line, text, truncated } = hit.match;
    const row = { ...origin(hit.receipt, hit.queryIndexes), field: hit.field, line, text, truncated };
    if (!admit(result.matches, row)) {
      for (const i of hit.queryIndexes) coverage[i] = "partial";
      continue;
    }
    // Admission favors the tail. Present fragments of the same line in source order.
    const later = result.matches.findIndex(other => other !== row && other.resultRef === row.resultRef &&
      other.field === row.field && other.line === line && selected.get(other)!.match.start > hit.match.start);
    if (later >= 0) {
      result.matches.pop();
      result.matches.splice(later, 0, row);
    }
    selected.set(row, hit);
  }
  // Spend only leftover space on context. A neighboring line must never displace an exact match.
  if (grouped) addNeighbors(selected, terms, fits);
  return display();
}
