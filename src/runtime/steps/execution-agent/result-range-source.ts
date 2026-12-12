import { createHash } from "node:crypto";
import { describeClippedExecutionFields, readExecutionResultTextFields, type ExecutionResultTextField } from "../../context/execution-result-window.js";
import { estimateTextTokens } from "../../context/token-estimator.js";
import type { RoleCallFrame, RoleCallLedgerHead, RoleCapabilityExecution } from "../../orchestration/role-calls/index.js";
import { allocateExecutionResultWindow, type ExecutionResultBudget } from "./capability-result-budget.js";
import { isRetainedTextSearchQuery, type ExecutionResultLineSelection, type ExecutionResultSearchSelection } from "./result-range-contract.js";
import { countResultLines, findResultLines, readResultLines, type ResultLineMatch } from "./retained-result-lines.js";

type RetainedChannel = Readonly<{ field: ExecutionResultTextField; shown: number; total: number; lineCount?: number }>;
export type RetainedResultRange = Readonly<{
  resultRef: string;
  executionId: string;
  capabilityId: string;
  channels: readonly RetainedChannel[];
}>;
type ResultIdentity = Readonly<{ resultRef: string; executionId?: string; capabilityId?: string }>;
type SearchMatch = ResultIdentity & ResultLineMatch & { field: ExecutionResultTextField };
type SourceMatch = ResultIdentity & { channels: readonly RetainedChannel[] };
export type RetainedLookupResult =
  | Readonly<{ status: "unavailable" | "invalid_range"; totalLines?: number }>
  | Readonly<ResultIdentity & { status: "read"; field: ExecutionResultTextField; startLine: number;
      endLine: number; totalLines: number; text: string; truncated: boolean }>
  | Readonly<{ status: "searched"; matches: readonly SearchMatch[]; sources: readonly SourceMatch[]; truncated: boolean }>;

// The ledger owns immutable receipts. Repeated decisions reuse measured prefixes without retaining old requests.
const measured = new WeakMap<RoleCapabilityExecution, {
  tokens: number; asciiRatio?: number; nonAsciiRatio?: number; channels: readonly RetainedChannel[];
}>();

function clippedChannels(execution: RoleCapabilityExecution, budget: ExecutionResultBudget): readonly RetainedChannel[] {
  const cached = measured.get(execution);
  const asciiRatio = budget.tokenEstimation?.asciiCharactersPerToken;
  const nonAsciiRatio = budget.tokenEstimation?.nonAsciiBytesPerToken;
  if (cached && cached.tokens === budget.tokens && cached.asciiRatio === asciiRatio && cached.nonAsciiRatio === nonAsciiRatio) {
    return cached.channels;
  }
  const window = allocateExecutionResultWindow(execution, budget);
  const exactFields = readExecutionResultTextFields(execution.exactResult);
  const channels = window ? describeClippedExecutionFields(window, execution.exactResult).map(channel => ({
    ...channel, lineCount: countResultLines(exactFields.find(row => row.field === channel.field)!.text),
  })) : [];
  measured.set(execution, { tokens: budget.tokens, asciiRatio, nonAsciiRatio, channels: Object.freeze(channels) });
  return channels;
}

function isActiveExecutionAgent(head: RoleCallLedgerHead, call: RoleCallFrame): boolean {
  if (head.policy.authority.rootContractId !== "execution_agent" || head.state.phase !== "running") return false;
  if (head.state.activeCallId !== call.callId || head.state.rootCallId !== call.callId) return false;
  if (call.parentCallId !== null || call.status !== "active") return false;
  const root = head.state.calls.find(frame => frame.callId === call.callId);
  return root?.status === "active" && root.roleId === call.roleId && root.activationCount === call.activationCount;
}

function resultRefFor(requestId: string, execution: RoleCapabilityExecution): string {
  const binding = JSON.stringify([requestId, execution.callId, execution.executionId]);
  return "result-" + createHash("sha256").update(binding).digest("base64url").slice(0, 16);
}

function* retainedExecutions(head: RoleCallLedgerHead, call: RoleCallFrame, budget: ExecutionResultBudget) {
  if (!isActiveExecutionAgent(head, call)) return;
  for (const execution of head.state.capabilityExecutions) {
    if (execution.callId !== call.callId || execution.status !== "settled") continue;
    const channels = clippedChannels(execution, budget);
    if (!channels.length) continue;
    const source = { resultRef: resultRefFor(head.state.requestId, execution), executionId: execution.executionId,
      capabilityId: execution.capabilityId, channels };
    yield { execution, source };
  }
}

export function listRetainedResultRanges(
  head: RoleCallLedgerHead, call: RoleCallFrame, budget: ExecutionResultBudget,
): readonly RetainedResultRange[] {
  return Array.from(retainedExecutions(head, call, budget), row => row.source);
}

function displayIdentity(source: RetainedResultRange): ResultIdentity {
  // The fixed-length resultRef always resolves the receipt, even for an unusually long plugin ID.
  return { resultRef: source.resultRef,
    ...(source.executionId.length <= 96 ? { executionId: source.executionId } : {}),
    ...(source.capabilityId.length <= 96 ? { capabilityId: source.capabilityId } : {}) };
}

export function readRetainedResultLines(
  head: RoleCallLedgerHead, call: RoleCallFrame, budget: ExecutionResultBudget, selection: ExecutionResultLineSelection,
): RetainedLookupResult {
  for (const { execution, source } of retainedExecutions(head, call, budget)) {
    if (source.resultRef !== selection.resultRef) continue;
    const field = readExecutionResultTextFields(execution.exactResult).find(row => row.field === selection.field);
    if (!field) break;
    // Budget the whole read, including its identity and the decision message that carries the selection.
    // A line range can use up to one eighth of the model window; no fixed character or line count is imposed.
    const identity = displayIdentity(source);
    const metadata = { ...identity, field: field.field, status: "read", startLine: selection.startLine,
      endLine: selection.endLine, totalLines: field.text.length, truncated: false, text: "" };
    const headerTokens = estimateTextTokens(JSON.stringify(metadata), budget.tokenEstimation);
    const lookupAllowance = Math.min(4_096, Math.floor(budget.tokens / 4));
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

function* matchingReceiptLines(execution: RoleCapabilityExecution, query: string, budget: ExecutionResultBudget) {
  for (const { field, text } of readExecutionResultTextFields(execution.exactResult)) {
    for (const match of findResultLines(text, query, budget)) yield { ...match, field };
  }
}

/** Keep the first hit from each receipt ahead of additional hits from the same receipt. */
export function searchRetainedResultText(
  head: RoleCallLedgerHead, call: RoleCallFrame, budget: ExecutionResultBudget, selection: ExecutionResultSearchSelection,
): RetainedLookupResult {
  if (!isActiveExecutionAgent(head, call) || !isRetainedTextSearchQuery(selection.query)) return { status: "unavailable" };
  const { query } = selection;
  const sources: SourceMatch[] = [];
  const firstHits: SearchMatch[] = [];
  const otherHits: SearchMatch[] = [];
  let truncated = false;
  for (const { execution, source } of retainedExecutions(head, call, budget)) {
    const id = displayIdentity(source);
    if ([source.resultRef, source.executionId, source.capabilityId].includes(query)) {
      if (sources.length < MAX_SEARCH_ROWS) sources.push({ ...id, channels: source.channels });
      else truncated = true;
    }
    let hasHit = false;
    for (const match of matchingReceiptLines(execution, query, budget)) {
      const target = hasHit ? otherHits : firstHits;
      if (!match.text.includes(query) || target.length >= MAX_SEARCH_ROWS) {
        truncated = true;
        break;
      }
      target.push({ ...id, ...match });
      hasHit = true;
    }
  }
  // Limit the complete lookup, including JSON escaping, provenance and the number of independent sources.
  const result = { status: "searched" as const, matches: [] as SearchMatch[], sources, truncated };
  const fits = () => estimateTextTokens(JSON.stringify(result), budget.tokenEstimation) <= Math.min(840, budget.tokens);
  while (sources.length && !fits()) {
    sources.pop();
    result.truncated = true;
  }
  for (const hit of [...firstHits, ...otherHits]) {
    if (result.matches.length + sources.length >= MAX_SEARCH_ROWS) {
      result.truncated = true;
      break;
    }
    result.matches.push(hit);
    if (!fits()) {
      result.matches.pop();
      result.truncated = true;
    }
  }
  return result;
}
