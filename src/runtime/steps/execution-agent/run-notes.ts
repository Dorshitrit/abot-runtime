import type { ChatMessage } from "../../../model-gateway/types.js";
import { resolveExecutionEvidenceCheckpoint } from "../../context/execution-compaction-checkpoint-selection.js";
import { projectExecutionCompactionObjective } from "../../context/execution-compaction-objective.js";
import type { SemanticCompactionCheckpoint } from "../../context/semantic-compaction/contracts.js";
import type { RequestContextCompactionStore } from "../../context/semantic-compaction/store.js";
import { estimateTextTokens } from "../../context/token-estimator.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import type { RequestExecutionSeed } from "../../request/contracts.js";
import type { RequestSteeringSnapshot } from "../../request/request-steering.js";
import type { ExecutionAgentDecision } from "./contracts.js";
import { resolveExecutionDecisionContextBudget } from "./capability-result-budget.js";
import { resultSourceLabels, resultSourceTarget } from "./result-range-source.js";

export const runNoteProperties = {
  mode: { type: "string", enum: ["save", "search"] },
  text: { type: "string", minLength: 1, maxLength: 2_000,
    description: "Save a finding or search by keyword. Use '#1 keyword' within a note, '#1' for a preview or '#1 @240' from character offset 240." },
};

type Note = { id: string; text: string; target?: string; sourceRef?: string };
type Excerpt = { id: string; start: number; end: number; total: number; text: string };
type Book = {
  requestId: string; callId: string; notes: Note[]; checkpoint?: SemanticCompactionCheckpoint;
  opened: Excerpt[]; revision: number; steps: number; stalled: number; miss?: string; reply?: object;
};
// Local to one live run. Neither agent-authored notes nor searches enter the session or long-term memory.
const books = new WeakMap<RequestContextCompactionStore, Book>();

function bookFor(request: RequestExecutionSeed, callId: string) {
  const book = request.contextCompactionStore && books.get(request.contextCompactionStore);
  return book?.requestId === request.requestId && book.callId === callId ? book : undefined;
}

export function sourceNotes(checkpoint: SemanticCompactionCheckpoint, searchable?: ReadonlySet<string>) {
  return checkpoint.sourceDigests.filter(row => row.sourceRef.startsWith("tool-result:"))
    .map((row, index) => ({ ...row, id: "#" + (index + 1), executionId: row.sourceRef.slice("tool-result:".length) }))
    .filter(row => !searchable || searchable.has(row.executionId));
}

/** Keep the verified source bindings, with pointers in place of note text. */
function indexRunNotes(checkpoint: SemanticCompactionCheckpoint, hasNotebook: boolean,
  searchable?: ReadonlySet<string>): SemanticCompactionCheckpoint {
  const ids = new Map(sourceNotes(checkpoint, searchable).map(row => [row.sourceRef, row.id]));
  return {
    ...checkpoint,
    sourceDigests: checkpoint.sourceDigests.map(row => ({ ...row, digest: ids.get(row.sourceRef) ?? row.digest })),
    // Only the notebook can reopen cross-source findings. Source lookups return original output.
    ...(hasNotebook && { continuation: { ...checkpoint.continuation, findings: [] } }),
  };
}

function sourceTargets(head: RoleCallLedgerHead, callId: string) {
  const executions = head.state.capabilityExecutions.filter(row => row.callId === callId && row.status === "settled");
  return new Map(executions.map(row => [row.executionId, resultSourceTarget(row)]));
}

// Offsets are in Unicode code points. Merge adjacent or overlapping ranges of the same note.
const EXCERPT_LENGTH = 240;
function openExcerpt(opened: Excerpt[], note: Note, start: number) {
  const chars = Array.from(note.text);
  let end = Math.min(start + EXCERPT_LENGTH, chars.length);
  if (start >= end) return false;
  for (let i = opened.length - 1; i >= 0; i--) {
    const prior = opened[i]!;
    if (prior.id !== note.id || prior.end < start || prior.start > end) continue;
    if (prior.start <= start && prior.end >= end) return false;
    start = Math.min(start, prior.start);
    end = Math.max(end, prior.end);
    opened.splice(i, 1);
  }
  opened.push({ id: note.id, start, end, total: chars.length, text: chars.slice(start, end).join("") });
  return true;
}

function searchNotes(entries: Note[], text: string, opened: Excerpt[]) {
  const query = text.trim().toLowerCase();
  const first = query.split(/\s/u, 1)[0]!;
  const selected = entries.find(row => row.id === first || row.id === "#" + first || row.sourceRef?.toLowerCase() === first);
  const needle = selected ? query.slice(first.length).trimStart() : query;
  const offset = selected && /^@\d+$/u.test(needle) ? Number(needle.slice(1)) : undefined;
  const matches: string[] = [];
  let added = false;
  for (const entry of selected ? [selected] : entries) {
    const pos = offset === undefined ? entry.text.toLowerCase().indexOf(needle) : 0;
    if (pos < 0 && (selected || !entry.target?.toLowerCase().includes(needle))) continue;
    matches.push(entry.id);
    if (matches.length > 3) continue;
    const start = offset ?? (pos > 0 ? Math.max(0, Array.from(entry.text.slice(0, pos)).length - 80) : 0);
    if (openExcerpt(opened, entry, start)) added = true;
  }
  return { added, reply: { total: matches.length, matches: matches.slice(0, 3), ...(!added && { noNewText: true }) } };
}

export function projectRunNotes(request: RequestExecutionSeed, head: RoleCallLedgerHead, callId: string,
  budget = resolveExecutionDecisionContextBudget(request), mode: "notes" | "sources" = "notes",
  priorSearchable?: ReadonlySet<string>) {
  if (!request.contextCompactionStore) return;
  const targets = sourceTargets(head, callId);
  if (!targets.size) return;
  const book = mode === "notes" ? bookFor(request, callId) : undefined;
  const current = book?.revision === head.revision && (!book.checkpoint ||
    request.contextCompactionStore.get(book.checkpoint.scopeId) === book.checkpoint);
  // As with retained results, use the role's safety limit for internal decisions.
  const available = mode === "notes" &&
    (!current || (book.stalled < 2 && book.steps < head.policy.limits.maxCapabilityExecutions));
  const projections = new WeakSet<ChatMessage>();
  // Interactive notes can open their own digests. A source-only view depends on the actual lookup offer.
  const readable = (searchable?: ReadonlySet<string>) => available ? undefined : searchable ?? new Set<string>();
  const index = (checkpoint: SemanticCompactionCheckpoint, searchable?: ReadonlySet<string>) =>
    indexRunNotes(checkpoint, mode === "notes", readable(searchable));
  function render(checkpoint?: SemanticCompactionCheckpoint, searchable?: ReadonlySet<string>): ChatMessage {
    // A trial compaction must not erase the live selection if its candidate is discarded.
    const active = book && book.checkpoint === checkpoint ? book : undefined;
    const sources = checkpoint ? sourceNotes(checkpoint, readable(searchable)).map(({ id, executionId }) =>
      ({ id, target: targets.get(executionId) ?? executionId })) : [];
    const label = resultSourceLabels(sources.map(row => row.target));
    const notes = sources.map(row => ({ id: row.id, title: "Compacted " + label(row.target) }));
    for (const { id } of book?.notes ?? []) notes.push({ id, title: "Saved note" });
    // Keep the newest titles in view. IDs and search cover the full notebook.
    let remaining = Math.floor(budget.contextWindowTokens / 64);
    let start = notes.length;
    while (start > 0) {
      remaining -= estimateTextTokens(JSON.stringify(notes[start - 1]), budget.tokenEstimation) + 1;
      if (remaining < 0 && start < notes.length) break;
      start--;
    }
    const message: ChatMessage = { role: "user", content: JSON.stringify(mode === "sources" ? {
      kind: "runtime_compacted_sources_v1", authority: "reference_only",
      sources: notes.slice(start),
      ...(start ? { omittedOlderTitles: start } : {}),
    } : {
      kind: "runtime_run_notes_v1", authority: "reference_only",
      usage: available
        ? "Temporary data only. Use run_notes to save findings or search by keyword or '#1 keyword'. An ID or sourceRef alone previews the start. Continue from end (e.g. '#1 @240'). Reuse opened excerpts until compaction."
        : "Use the visible excerpts and continue the task. Note actions are paused for this step.",
      ...(notes.length ? { notes: notes.slice(start) } : {}),
      ...(start ? { omittedOlderTitles: start } : {}),
      ...(checkpoint?.continuation.findings.length ? { findingsId: "findings" } : {}),
      ...(active?.opened.length ? { opened: active.opened } : {}),
      ...(active && current ? { reply: active.reply } : {}),
    }) };
    projections.add(message);
    return message;
  }
  const message = render();
  return { message, available, render, index, owns: (row: ChatMessage) => projections.has(row),
    indexPrevious: (checkpoint: SemanticCompactionCheckpoint) => index(checkpoint, priorSearchable) };
}

export function applyRunNote(request: RequestExecutionSeed, head: RoleCallLedgerHead, callId: string,
  steering: RequestSteeringSnapshot, decision: Extract<ExecutionAgentDecision, { action: "run_notes" }>) {
  const store = request.contextCompactionStore!;
  const checkpoint = resolveExecutionEvidenceCheckpoint({
    requestId: request.requestId, callId, store, prompt: request.prompt, updates: steering.updates,
    objective: projectExecutionCompactionObjective(request.prompt, steering.updates), sourceRevision: head.revision,
  });
  const previous = bookFor(request, callId);
  const sameWindow = previous && previous.checkpoint === checkpoint ? previous : undefined;
  const current = sameWindow?.revision === head.revision ? sameWindow : undefined;
  const book: Book = { requestId: request.requestId, callId, checkpoint, notes: [...(previous?.notes ?? [])],
    opened: [...(sameWindow?.opened ?? [])], revision: head.revision, steps: (current?.steps ?? 0) + 1, stalled: 0 };
  if (decision.mode === "save") {
    const existing = book.notes.find(row => row.text === decision.text);
    const note = existing ?? { id: "note-" + (book.notes.length + 1), text: decision.text };
    if (existing) book.stalled = (current?.stalled ?? 0) + 1;
    else book.notes.push(note);
    book.reply = { saved: note.id };
  } else {
    const notes = checkpoint ? sourceNotes(checkpoint) : [];
    const targets = sourceTargets(head, callId);
    const entries: Note[] = [...book.notes, ...notes.map(row => ({
      id: row.id, sourceRef: row.sourceRef, text: row.digest, target: targets.get(row.executionId),
    }))];
    if (checkpoint?.continuation.findings.length)
      entries.push({ id: "findings", text: checkpoint.continuation.findings.join("\n") });
    const { added, reply } = searchNotes(entries, decision.text, book.opened);
    if (!reply.total) book.miss = decision.text.trim().toLowerCase();
    if (!added && (reply.total || book.miss === current?.miss)) book.stalled = (current?.stalled ?? 0) + 1;
    book.reply = reply;
  }
  books.set(store, book);
}
