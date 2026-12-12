import type { ChatMessage } from "../../../model-gateway/types.js";
import { assessRequestMessagesBudget } from "../../context/request-context-budget.js";
import type { RequestContextBudget } from "../../context/request-context-contracts.js";
import type { RoleCallFrame, RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import { projectExecutionResultBudget, resolveExecutionResultBudget } from "./capability-result-budget.js";
import type { ExecutionAgentDecision } from "./contracts.js";
import { searchRetainedSummaryRefs } from "./retained-checkpoint-index.js";
import { buildRetainedRangeManifest } from "./result-range-manifest.js";
import {
  listRetainedResultRanges, readRetainedResultLines, searchRetainedResultText, type RetainedLookupResult,
} from "./result-range-source.js";

type Lookup = Extract<ExecutionAgentDecision, { action: "read_result_lines" | "search_result_text" }>;
type Finding = Readonly<{ key: string; message: ChatMessage; refs: readonly string[]; completed: boolean }>;
type LookupState = Readonly<{
  callId: string; activation: number; steeringVersion: number; receipts: RoleCallLedgerHead["state"]["capabilityExecutions"];
  count: number; repeated: boolean; latest: Finding; findings: readonly Finding[];
}>;

// The immutable ledger owns original output. Only bounded lookup replies survive between decisions in this activation.
const lookups = new WeakMap<RequestExecutionSeed, LookupState>();
const MAX_FINDINGS = 96;

function current(request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number) {
  if (head.state.requestId !== request.requestId || head.state.phase !== "running" || head.state.activeCallId !== call.callId || call.status !== "active") return;
  const state = lookups.get(request);
  if (state?.callId === call.callId && state.activation === call.activationCount &&
      state.steeringVersion === version && state.receipts === head.state.capabilityExecutions) return state;
}

function lookupRefs(result: RetainedLookupResult): readonly string[] {
  if (result.status === "read") return [result.resultRef];
  if (result.status !== "searched") return [];
  return [...new Set([...result.matches, ...result.sources].map(row => row.resultRef))];
}

export function selectRetainedResultView(
  request: RequestExecutionSeed, call: RoleCallFrame, version: number, decision: Lookup, head: RoleCallLedgerHead, catalog?: ChatMessage,
) {
  if (head.state.requestId !== request.requestId) return;
  const previous = current(request, head, call, version);
  const budget = resolveExecutionResultBudget(request);
  const selection = decision.action === "search_result_text" ? { query: decision.query }
    : { resultRef: decision.resultRef, field: decision.field, startLine: decision.startLine, endLine: decision.endLine };
  const key = JSON.stringify(selection);
  const known = previous?.findings.find(row => row.key === key);
  let finding = known;
  if (!finding) {
    const result = decision.action === "search_result_text" ? searchRetainedResultText(head, call, budget, decision)
      : readRetainedResultLines(head, call, budget, decision);
    const summaries = decision.action === "search_result_text" ? searchRetainedSummaryRefs(catalog, decision.query) : undefined;
    const summaryRefs = summaries?.resultRefs ?? [];
    const message: ChatMessage = { role: "user", content: JSON.stringify({
      kind: "runtime_retained_result_lookup_v1", authority: "canonical_role_call_ledger",
      presenceEffect: "tool_evidence_only", selection, ...result,
      ...(summaryRefs.length ? { checkpointSummaryMatches: summaryRefs } : {}),
      ...(summaries?.truncated ? { moreCheckpointSummaryMatches: true } : {}),
    }) };
    // An empty search is evidence too. Its truncation metadata distinguishes omitted matches from no matches.
    finding = { key, message, refs: [...new Set([...lookupRefs(result), ...summaryRefs])],
      completed: result.status === "read" || result.status === "searched" };
  }
  const prior = previous?.findings ?? [];
  const findings = finding.completed ? [finding, ...prior.filter(row => row.key !== key)].slice(0, MAX_FINDINGS) : prior;
  lookups.set(request, {
    callId: call.callId, activation: call.activationCount, steeringVersion: version, receipts: head.state.capabilityExecutions,
    latest: finding, findings, count: (previous?.count ?? 0) + 1, repeated: previous?.latest.key === key,
  });
}

export function projectRetainedResultOffer(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number, budget: RequestContextBudget,
) {
  const sources = listRetainedResultRanges(head, call, projectExecutionResultBudget(budget));
  if (!sources.length) return;
  const state = current(request, head, call, version);
  const { availableInputTokens } = assessRequestMessagesBudget({ messages: [], budget }).budget;
  const refs = state?.findings.flatMap(row => row.refs) ?? [];
  const offer = buildRetainedRangeManifest(sources, availableInputTokens, budget.tokenEstimation, refs);
  if (!offer) return;
  return { ...offer, mayRead: !state?.repeated && (state?.count ?? 0) < head.policy.limits.maxCapabilityExecutions };
}

export function projectLookupEvidence(
  request: RequestExecutionSeed, head: RoleCallLedgerHead, call: RoleCallFrame, version: number, consumer: "decision" | "response",
) {
  const state = current(request, head, call, version);
  const latest = consumer === "decision" ? state?.latest : state?.findings[0];
  const earlier = state?.findings.filter(row => row !== latest).map(row => row.message) ?? [];
  return { latest: latest?.message, earlier, preferredRefs: [...new Set(state?.findings.flatMap(row => row.refs))] };
}
