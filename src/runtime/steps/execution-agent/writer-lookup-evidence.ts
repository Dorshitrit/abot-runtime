import type { ChatMessage } from "../../../model-gateway/types.js";
import type { ExecutionCompactedSources } from "../../context/execution-compacted-evidence.js";
import type { ModelStepContextCompactionController, OptionalProviderContextProjection } from "../../model/context-compaction-contracts.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import { writerLookupSelection } from "./evidence-lifecycle.js";
import { resultRefFor, type RetainedLookupResult } from "./result-range-source.js";

type Selection = NonNullable<ReturnType<typeof writerLookupSelection>>;

/** Measure optional writer choices with their schema. Never force compaction to advertise a lookup. */
export function optionalWriterLookup(
  messages: readonly ChatMessage[],
  existing: OptionalProviderContextProjection | undefined,
  offer: ((view: readonly ChatMessage[]) => readonly ChatMessage[]) | undefined,
  replies: readonly ChatMessage[] = [],
): OptionalProviderContextProjection {
  const prior = existing?.rowCount ?? 0;
  const rowCount = prior + replies.length + (offer ? 1 : 0);
  return {
    ...existing,
    rowCount,
    offerOnSubset: replies.length ? offer : undefined,
    render(count) {
      const base = existing?.render(Math.min(count, prior)) ?? messages;
      const retained = Math.min(replies.length, Math.max(0, count - prior));
      // Keep the newest whole excerpt first. Never present an omitted result as a negative match.
      const view = retained ? [...base, ...replies.slice(-retained)] : replies.length ? [...base, {
        role: "user" as const,
        content: JSON.stringify({ kind: "runtime_writer_lookup_v1", result: { status: "excerpt_exceeds_budget" } }),
      }] : base;
      return count === rowCount && offer ? offer(view) : view;
    },
  };
}

type WriterEvidence = {
  compacted?: Pick<ExecutionCompactedSources, "scopeId" | "sources">;
  hasVerifiedCompactedEvidence(messages: readonly ChatMessage[]): boolean;
  selectedSourceText?(executionId: string): string | undefined;
};
type Excerpt = {
  executionId: string; field: string; startLine: number; endLine: number; text: string; truncated?: boolean;
};

// A short value embedded in a different line (e.g. 42 inside 142) is not the selected evidence.
function containsLines(source: string | undefined, text: string) {
  if (!source) return false;
  const value = text.replace(/\r?\n$/u, "");
  if (!value) return false;
  for (let index = source.indexOf(value); index >= 0; index = source.indexOf(value, index + 1)) {
    if (index > 0 && source[index - 1] !== "\n") continue;
    const end = index + value.length;
    if (end === source.length || source[end] === "\n" || source.startsWith("\r\n", end)) return true;
  }
  return false;
}

/** Only project output already selected by the EA and verified for this writer.
 * Never forward a mixed-source query or infer authority from model-visible JSON. */
function excerpts(selection: Selection, evidence: WriterEvidence, requestId: string, callId: string) {
  const allowed = new Map(evidence.compacted?.sources.filter(source => selection.verifiedIds.has(source.executionId)).map(source =>
    [resultRefFor(requestId, { callId, executionId: source.executionId }), source]));
  if (!allowed.size) return [];
  const rows: Excerpt[] = [];
  const hints: Excerpt[] = [];
  const add = (ref: string, field: string, startLine: number, endLine: number, text: string, truncated = false, hint = false) => {
    const source = allowed.get(ref);
    if (!source || !text || containsLines(source.digest, text) ||
        containsLines(evidence.selectedSourceText?.(source.executionId), text)) return;
    (hint ? hints : rows).push({ executionId: source.executionId, field, startLine, endLine, text, ...(truncated && { truncated }) });
  };
  for (const message of selection.visible) {
    const result = JSON.parse(message.content) as RetainedLookupResult;
    if (result.status === "read") {
      add(result.resultRef, result.field, result.startLine, result.endLine, result.text, result.truncated);
    } else if (result.status === "searched") {
      for (const match of result.matches) {
        const { resultRef, field } = match;
        for (const { line, text, truncated, before, after } of "lines" in match ? match.lines : [match]) {
          add(resultRef, field, line, line, text, truncated);
          if (before) add(resultRef, field, line - 1, line - 1, before, before.startsWith("…"), true);
          if (after) add(resultRef, field, line + 1, line + 1, after, after.endsWith("…"), true);
        }
      }
    }
  }
  // Ranges already have overlapping reads removed. Prefer them over hits or neighboring previews
  // for the same positions, but keep distinct fragments of a very long line.
  return [...rows, ...hints].filter((row, i, all) => {
    if (row.startLine !== row.endLine) return true;
    const text = row.truncated ? row.text.replace(/^…|…$/gu, "") : row.text;
    return !all.some((other, j) => j !== i && other.executionId === row.executionId && other.field === row.field &&
      other.startLine <= row.startLine && other.endLine >= row.endLine &&
      (other.text.length > row.text.length || (j < i && other.text.length === row.text.length)) && other.text.includes(text));
  });
}

export function withWriterLookups(
  request: Pick<RequestExecutionSeed, "requestId" | "contextCompactionStore">,
  call: { callId: string; activationCount: number }, version: number, evidence: WriterEvidence,
  controller: ModelStepContextCompactionController,
): ModelStepContextCompactionController {
  if (!evidence.compacted) return controller;
  const selection = writerLookupSelection(request, call, version, evidence.compacted.scopeId);
  if (!selection) return controller;
  const rows = excerpts(selection, evidence, request.requestId, call.callId);
  if (!rows.length) return controller;
  return {
    ...controller,
    projectOptionalProviderContext(messages) {
      const anchor = messages.findIndex(message => evidence.hasVerifiedCompactedEvidence([message]));
      if (anchor < 0) return;
      return {
        rowCount: rows.length,
        render(count) {
          if (!count) return messages;
          const extra: ChatMessage = { role: "user", content: JSON.stringify({
            kind: "runtime_retrieved_output_excerpts_v1", authority: "passive_reference_only",
            coverage: "selected_saved_output_only", excerpts: rows.slice(0, count), omitted: rows.length - count,
          }) };
          return [...messages.slice(0, anchor + 1), extra, ...messages.slice(anchor + 1)];
        },
      };
    },
  };
}
