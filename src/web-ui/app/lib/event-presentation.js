import { isGenericDelegatedProgressEvent } from "./delegated-progress-presentation.js";
import { isBlockedCompletion } from "./completion-presentation.js";
import { failureResponseText, presentFailureText } from "./failure-presentation.js";
import { isDiscardedCompaction } from "./context-compaction-state.js";
import { basketActivitySummary, basketStatusLabel } from "./tool-basket-activity-fields.js";
import { textOf } from "./text-format.js";
import { isStopResult } from "./request-stop-state.js";
import { commandActivity, commandLabel } from "./command-activity.js";
import { FILE_PAYLOAD_TOOL_REQUEST_LABEL, isFilePayloadToolRequest } from "./file-payload-handoff.js";
import {
  isRoleDelegationEvent,
  projectRoleDelegationEvent,
} from "./role-delegation-event.js";

import {
  isRoleReturnEvent,
  projectRoleReturnEvent,
} from "./role-return-event.js";

function canMergeEventTimelineEntries(previous, event, name, summary) {
  if (!previous) return false;
  if (isRoleDelegationEvent(previous) || isRoleDelegationEvent(event)) return false;
  if (isRoleReturnEvent(previous) || isRoleReturnEvent(event)) return false;
  if (previous.name !== name) return false;
  if (previous.summary !== summary) return false;
  if (previous.tone !== event.tone) return false;
  if (textOf(previous.requestId) !== textOf(event.requestId)) return false;
  if (textOf(previous.stage) !== textOf(event.stage)) return false;
  return textOf(previous.phase) === textOf(event.phase);
}

export function buildEventTimelineEntries(events) {
  const entries = [];
  for (const event of events) {
    if (isGenericRequestProcessingEvent(event)) continue;
    if (isGenericDelegatedProgressEvent(event)) continue;
    const name = textOf(event.name || event.rawType || event.type);
    if (!name) continue;
    const summary = textOf(event.summary);
    const previous = entries[entries.length - 1];
    if (canMergeEventTimelineEntries(previous, event, name, summary)) {
      previous.count = (previous.count || 1) + (event.count || 1);
      if (typeof event.eventSequence === "number")
        previous.eventSequence = Math.max(
          previous.eventSequence ?? 0,
          event.eventSequence,
        );
      if (typeof event.lastSeqNo === "number")
        previous.lastSeqNo = event.lastSeqNo;
      continue;
    }
    entries.push({
      ...event,
      name,
      summary,
      count: event.count || 1,
    });
  }
  return entries;
}

export function titleCaseEventValue(value) {
  const normalized = textOf(value)
    .replaceAll(/[_\.-]+/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
  if (!normalized) return "";
  return normalized
    .split(" ")
    .filter(Boolean)
    .map((part) => part[0].toUpperCase() + part.slice(1))
    .join(" ");
}

function isSupervisorSkillReadTitle(message, name) {
  if (message.type !== "event") return false;
  if (message.stage !== "supervisor") return false;
  if (message.phase !== "skills") return false;
  return ["Read Skills: ", "Read skill: "].some((prefix) => name.startsWith(prefix));
}

export function formatToolName(rawTool) {
  const value = textOf(rawTool).trim();
  if (!value) return "";
  const known = {
    write_file: "file writer",
    read_file: "file reader",
    read_files: "file reader",
    text_editor: "text editor",
    exec: "terminal",
    web_search: "web search",
    web_fetch: "web fetch",
    web_open: "page open",
    web_find: "in-page search",
    web_read: "open page read",
    memory_search: "memory search",
    memory_get: "memory lookup",
  };
  return known[value] || titleCaseEventValue(value);
}

export function getRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value
    : null;
}

export function getNumber(value, fallback = 0) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function getPlanPayload(message) {
  const plan = getRecord(message.plan);
  if (!plan) return null;
  const rawItems = Array.isArray(plan.items) ? plan.items : [];
  const items = rawItems.flatMap((item) => {
    const record = getRecord(item);
    const title = textOf(record?.title).trim();
    if (!title) return [];
    return [
      {
        id: textOf(record.id),
        title,
        status: textOf(record.status, "pending"),
        order: getNumber(record.order, 0),
      },
    ];
  });
  return {
    summary: textOf(plan.summary),
    total: getNumber(plan.total, items.length),
    completed: getNumber(
      plan.completed,
      items.filter((item) => item.status === "done").length,
    ),
    items,
  };
}

export function getPlanItemPayload(message) {
  const item = getRecord(message.item);
  const title = textOf(item?.title).trim();
  if (!title) return null;
  return {
    id: textOf(item.id),
    title,
    status: textOf(item.status, "pending"),
    order: getNumber(item.order, 0),
  };
}

function isMissingSkillLookup(message) {
  if (message.type !== "event") return false;
  if (message.stage !== "supervisor") return false;
  if (message.phase !== "skills") return false;
  // Runtime-owned status text, before or after event enrichment.
  const name = textOf(message.name || message.rawType);
  const status = textOf(message.message || name);
  return (name === "runtime.state" || name === status)
    && status === "Skill lookup failed: knowledge_skill_not_found";
}

export function formatEventLabel(message) {
  if (isDiscardedCompaction(message)) return "Continuing with original context";
  if (isFilePayloadToolRequest(message)) return FILE_PAYLOAD_TOOL_REQUEST_LABEL;
  const basketStatus = basketStatusLabel(message);
  if (basketStatus !== undefined) return basketStatus;
  const receipt = projectRoleReturnEvent(message);
  if (receipt) return receipt.outcome === "failed" ? "Planner failed" : "Returned result";
  const delegation = projectRoleDelegationEvent(message);
  if (delegation) return `Delegated to ${titleCaseEventValue(delegation.childRole)}`;
  const name = textOf(message.name || message.rawType || message.type);
  const status = textOf(message.status);
  const phase = textOf(message.phase);

  if (getPlanPayload(message) || getPlanItemPayload(message)) {
    return name || "Development progress";
  }
  if (
    name === "request_started" ||
    name === "request.started" ||
    name === "planning.started"
  ) {
    return "Preparing response";
  }
  if (name === "request_progress") {
    if (phase === "awaiting_tokens") return "Preparing response";
    if (phase === "awaiting_more_output") return "Answering";
    if (status === "failed") return "Response failed";
    return "Working";
  }
  if (
    name === "thinking.started" ||
    name === "thinking.delta" ||
    name === "planning.retry" ||
    name === "planning.failed"
  ) {
    return "Thinking";
  }
  if (name === "answer.started" || name === "token") return "Answering";
  if (name === "request.completed" || message.type === "completed") {
    return isBlockedCompletion(message) ? "Request blocked" : "Response ready";
  }
  if (name === "request.failed" || message.type === "failed") {
    return isStopResult(message) ? "Response stopped" : "Response failed";
  }
  if (isMissingSkillLookup(message)) return "Skill not found";
  if (name === "runtime.state") {
    return status || textOf(message.output) || "Runtime state";
  }
  if (name === "tool.intent") return "Next action";
  const command = commandActivity(message);
  if (command) return `${titleCaseEventValue(message.tool || message.toolActivity.tool)} · ${commandLabel(command)}`;
  if (isUncompletedToolEvent(message))
    return uncompletedToolLabel(message, name);
  if (name.startsWith("tool.")) {
    const toolName = formatToolName(message.tool);
    if (status) return status;
    if (name === "tool.completed") {
      return toolName ? `${toolName} completed` : "Tool completed";
    }
    return toolName ? `Using ${toolName}` : "Using a tool";
  }
  if (isSupervisorSkillReadTitle(message, name)) return name;
  return titleCaseEventValue(name) || "Event";
}

function uncompletedToolLabel(message, name) {
  if (name === "tool.approval.rejected") return "Tool not approved";
  if (name === "tool.payload.failed") return "Tool not prepared";
  const toolName = formatToolName(message.tool);
  return toolName ? `${toolName} not completed` : "Tool not completed";
}

export function formatEventDetail(message) {
  if (isFilePayloadToolRequest(message)) return "";
  if (commandActivity(message)) return textOf(message.error || message.reason || message.intent);
  if (basketStatusLabel(message) !== undefined) return "";
  const basketSummary = basketActivitySummary(message);
  if (basketSummary !== undefined) return basketSummary;
  const receipt = projectRoleReturnEvent(message);
  if (receipt) return receipt.summary;
  const delegation = projectRoleDelegationEvent(message);
  if (delegation) return delegation.objective;
  if (isMissingSkillLookup(message)) return "";
  if (isStopResult(message)) return "Stopped by you.";
  const parts = [];
  const name = textOf(message.name || message.rawType || message.type);
  if (message.type === "failed" || name === "request.failed") return failureResponseText(message);
  const plan = getPlanPayload(message);
  if (plan?.summary) parts.push(plan.summary);
  const item = getPlanItemPayload(message);
  if (item) {
    parts.push(
      item.order > 0
        ? `item ${item.order}${plan?.total ? `/${plan.total}` : ""}`
        : "plan item",
    );
  }
  const intent = textOf(message.intent || getRecord(message.meta)?.intent);
  if (name === "tool.approval.required") {
    return intent || "Review this action before it runs.";
  }
  if (intent) parts.push(intent);
  if (message.tool) parts.push(formatToolName(message.tool));
  if (message.message) parts.push(textOf(message.message));
  if (message.output && message.name !== "runtime.state") {
    parts.push(textOf(message.output).slice(0, 120));
  }
  if (message.error) parts.push("error=" + presentFailureText(message.error));
  if (message.reason) parts.push(textOf(message.reason));
  return parts.join(" | ");
}

export function eventTone(message) {
  if (commandActivity(message)) return "neutral";
  if (isDiscardedCompaction(message)) return "neutral";
  if (isFilePayloadToolRequest(message)) return "neutral";
  if (isRoleReturnEvent(message)) return "neutral";
  const name = textOf(message.name || message.type);
  const normalized = name.toLowerCase();
  if (isStopResult(message)) return "neutral";
  if (isBlockedCompletion(message)) return "failed";
  if (isUncompletedToolEvent(message)) return "neutral";
  if (isMissingSkillLookup(message)) return "neutral";
  if (
    message.ok === false ||
    textOf(message.status).toLowerCase() === "failed" ||
    normalized.includes("failed") ||
    normalized.includes("rejected") ||
    normalized.includes("response failed") ||
    message.type === "failed"
  ) {
    return "failed";
  }
  if (
    normalized.includes("completed") ||
    normalized.includes("complete") ||
    normalized.includes("approved") ||
    normalized.includes("response ready") ||
    message.type === "completed"
  ) {
    return "done";
  }
  if (name === "thinking.delta") return "thinking";
  return "active";
}

export function isUncompletedToolEvent(message) {
  if (isFilePayloadToolRequest(message)) return false;
  const name = textOf(message.eventName || message.name || message.type);
  if (!name.startsWith("tool.")) return false;
  if (message.ok === false || message.toolActivity?.ok === false) return true;
  return [
    "tool.failed",
    "tool.payload.failed",
    "tool.approval.rejected",
  ].includes(name);
}

function isGenericRequestProcessingEvent(message) {
  if (message.type !== "event") return false;
  if (message.stage !== "supervisor" || message.phase !== "working") return false;
  if (message.tone === "failed" || message.error || eventTone(message) === "failed") return false;
  const name = textOf(message.eventName || message.name || message.rawType);
  const label = name === "runtime.state"
    ? textOf(message.message || message.status || message.output || message.summary || message.name)
    : name;
  return /^processing the request(?:\.{3}|…)?$/i.test(label.trim());
}

export function isLowValueActivityEvent(message) {
  const name = textOf(message.name || message.rawType || message.type);
  const type = textOf(message.type);
  if (type === "failed" || name === "request.failed" || isBlockedCompletion(message)) return false;
  return (
    isGenericRequestProcessingEvent(message) ||
    name === "request_started" ||
    name === "request.started" ||
    name === "request_progress" ||
    name === "session.title.updated" ||
    name === "request.lifecycle.changed" ||
    name === "request.model.selected" ||
    name === "planning.started" ||
    name === "thinking.started" ||
    name === "thinking.delta" ||
    name === "thinking.completed" ||
    name === "context.window.snapshot" ||
    name === "context.window.provider_usage" ||
    name === "model.step.timed_out" ||
    name === "model.issue.observed" ||
    name === "answer.started" ||
    name === "token" ||
    name === "request.completed" ||
    type === "completed"
  );
}

export function eventKeyFor(message, label, tone) {
  const name = textOf(message.name || message.rawType || message.type);
  const requestId = textOf(message.requestId);
  const tool = textOf(message.tool);
  const approvalId = textOf(message.approvalId);
  const status = textOf(message.status);
  const stage = textOf(message.stage);
  const phase = textOf(message.phase);
  return JSON.stringify([
    requestId,
    name,
    label,
    tone,
    tool,
    approvalId,
    status,
    stage,
    phase,
  ]);
}
