import { isDiscardedCompaction } from "./context-compaction-state.js";
import { isContextTokenCount, selectCompactionPercentages } from "./context-window-measurement.js";
import { textOf } from "./text-format.js";

// Only a scoped event may point at a cycle in the existing context reducer.
export function compactionReference(message, order, contextWindow) {
  if (!textOf(message.name).startsWith("context.compaction.")) return null;
  if (message.name === "context.compaction.progress") return null;
  const discarded = isDiscardedCompaction(message);
  if (!order.contextScope) return { discarded };
  const cycle = contextWindow?.cycles?.get(message.invocationId);
  if (!cycle) return { discarded };
  return { invocationId: cycle.invocationId, generation: cycle.generation, discarded };
}

function recordedCycle(event, contextWindow) {
  const reference = event.compaction || event;
  if (!reference.invocationId || contextWindow?.requestId !== event.requestId) return null;
  const cycle = contextWindow.cycles?.get(reference.invocationId);
  if (!cycle || cycle.generation !== (reference.generation || "")) return null;
  return cycle;
}

function standaloneStatus(event) {
  if (event.compaction?.discarded || isDiscardedCompaction(event)) return "discarded";
  const name = event.eventName || event.name || event.rawType;
  if (name === "context.compaction.completed") return "completed";
  if (name === "context.compaction.failed") return "failed";
  return "started";
}

function failureLabel(reason) {
  switch (reason) {
    case "context_compaction_timeout": return "Compaction timed out";
    case "request_aborted": return "Compaction cancelled";
    case "steering_superseded": return "Compaction superseded";
    case "required_content_exceeds_budget": return "Compaction failed · Input too large";
    default: return "Compaction failed";
  }
}

function compactionLabel(status, reason) {
  switch (status) {
    case "pending": return "Compacting context…";
    case "completed": return "Context compacted";
    case "discarded": return "Original context kept";
    case "interrupted": return "Compaction interrupted";
    case "conflicted": return "Compaction outcome unclear";
    case "failed": return failureLabel(reason);
    default: return "Compaction started";
  }
}

function tokenDetail(event, status) {
  if (!isContextTokenCount(event.beforeInputTokens)) return "";
  const before = event.beforeInputTokens.toLocaleString("en");
  if (status !== "completed" || !isContextTokenCount(event.afterInputTokens))
    return before + " input tokens before compaction";
  return before + " → " + event.afterInputTokens.toLocaleString("en") + " input tokens";
}

function compactionDetails(event, status) {
  if (status === "conflicted") return "Conflicting records for this compaction.";
  if (status === "interrupted") return "The request ended without a confirmed compaction result.";
  const reason = textOf(event.reason).replaceAll("_", " ");
  const facts = [tokenDetail(event, status), textOf(event.modelStep), reason].filter(Boolean);
  const description = textOf(event.message || event.summary);
  return [description, facts.join(" · ")].filter(Boolean).join("\n") || "No additional details recorded.";
}

function presentCompaction(event, cycle, streaming) {
  const recorded = cycle?.status || standaloneStatus(event);
  const status = recorded === "pending" && !streaming ? "started" : recorded;
  const evidence = cycle?.terminals[0]?.event || cycle?.started || event;
  const percentages = status === "completed" ? selectCompactionPercentages(evidence) : null;
  return {
    status,
    label: compactionLabel(status, evidence.reason),
    percentages,
    details: compactionDetails(evidence, status),
  };
}

// Anchor the disclosure at the first visible event, even for overlapping invocations.
// Unbound legacy events stay independent. Never infer a pairing from proximity.
export function groupTimelineCompactions(entries, { contextWindow, streaming }) {
  const seen = new Set();
  const result = [];
  for (const entry of entries) {
    if (entry.role !== "context") {
      result.push(entry);
      continue;
    }
    const cycle = recordedCycle(entry.event, contextWindow);
    if (cycle && seen.has(cycle)) continue;
    if (cycle) seen.add(cycle);
    const id = cycle
      ? JSON.stringify([cycle.requestId, "compaction", cycle.generation, cycle.invocationId])
      : entry.id;
    const compaction = presentCompaction(entry.event, cycle, streaming);
    result.push({ id, role: "context", kind: "compaction", compaction });
  }
  return result;
}
