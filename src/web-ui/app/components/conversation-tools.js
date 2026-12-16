import { createSkillActivityIcon } from "./conversation-skill-activity.js";
import { createConversationFileAction } from "./conversation-file-action.js";
import { createConversationToolEvidence } from "./conversation-tool-evidence.js";
import { commandLabel } from "../lib/command-activity.js";

const TOOL_STATUSES = new Set([
  "preparing", "running", "awaiting_approval", "tool_requested", "completed",
  "recorded", "failed", "empty", "unchanged", "incomplete",
]);

// Decorative only. Match a projected icon or whole words in a stable identifier,
// never labels, targets or output.
const TOOL_ICONS = [
  ["tables", ["tables"], "M3 4h18v16H3zM3 10h18M3 15h18M10 10v10"],
  ["rows", ["rows"], "M3 4h18v16H3zM3 9h18M3 15h18M7 12h10"],
  ["terminal", ["exec", "terminal", "shell", "command"], "M3 5l7 7-7 7m10 0h8"],
  ["mail", ["mail", "gmail", "email"], "M3 5h18v14H3zM3 6l9 7 9-7"],
  ["calendar", ["calendar", "schedule", "schedules"], "M4 5h16v16H4zM8 3v4m8-4v4M4 10h16M8 14h2m4 0h2m-8 3h2"],
  ["memory", ["memory"], "M4 6a8 3 0 1 0 16 0 8 3 0 1 0-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0"],
  ["feed", ["rss", "feed"], "M4 4a16 16 0 0 1 16 16M4 10a10 10 0 0 1 10 10M6 18a1 1 0 1 1-2 0 1 1 0 1 1 2 0"],
  ["search", ["search", "find", "lookup"], "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0m-2 5 6 6"],
  ["web", ["web", "browser", "url"], "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M2 12h20M12 2q-9 10 0 20 9-10 0-20"],
  ["folder", ["folder", "directory", "project"], "M3 18V5h6l3 3h8v3M3 19l3-8h16l-3 8z"],
  ["create", ["create", "write"], "M13 3H5v18h14V9l-6-6v6h6m-10 6h6m-3-3v6"],
  ["edit", ["edit", "update", "replace", "patch"], "M4 16 17 3l4 4L8 20l-5 1zM14 6l4 4M13 21h8"],
  ["code", ["json", "code", "outline"], "m7 6-6 6 6 6m10-12 6 6-6 6M14 3l-4 18"],
  ["file", ["read", "file", "document", "text"], "M13 3H5v18h14V9l-6-6v6h6M9 13h6m-6 4h5"],
  ["view", ["view", "inspect"], "M2 12q10-15 20 0-10 15-20 0m13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0"],
  ["screen", ["computer", "system", "desktop"], "M3 4h18v13H3zM12 17v4m-5 0h10"],
  ["automation", ["automation", "automations"], "M3 4h6v5H3zM15 15h6v5h-6zM9 6h6a3 3 0 0 1 3 3v6m-3-3 3 3 3-3"],
  ["basket", ["basket"], "M2 9h20l-3 11H5zM7 9l4-6m6 6-4-6M10 13v3m4-3v3"],
];
const GENERIC_TOOL = ["tool", [], "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z"];

function text(value) {
  return typeof value === "string" ? value : "";
}

function canShowToolActivity(requestId, actions) {
  if (!requestId) return false;
  return Array.isArray(actions) && actions.length > 0;
}

function hasToolActionIdentity(action) {
  return Boolean(text(action?.id));
}

function isRepeatedToolAction(count) {
  return Number.isSafeInteger(count) && count > 1;
}

function groupFacts(actions) {
  const counts = { read: 0, update: 0, action: 0, unchanged: 0, failed: 0, incomplete: 0, active: 0 };
  for (const action of actions) {
    const { status, activityGroup } = action;
    const kind = status === "completed" ? activityGroup.kind
      : ["unchanged", "failed", "incomplete"].includes(status) ? status : "active";
    counts[kind] += action.count;
  }
  return Object.entries(counts).filter(([, count]) => count > 0).map(([kind, count]) => {
    const plural = count !== 1 && ["read", "update", "action"].includes(kind);
    return `${count} ${kind}${plural ? "s" : ""}`;
  }).join(" · ");
}

export function createConversationTools({
  documentRoot = document,
  onOpenFile,
  canOpenFile,
  createFileChanges,
} = {}) {
  const requests = new Map();

  function requestState(requestId) {
    const existing = requests.get(requestId);
    if (existing) return existing;
    const state = {
      expanded: new Set(),
      nodes: new Map(),
    };
    requests.set(requestId, state);
    return state;
  }

  function element(tag, className, value = "") {
    const node = documentRoot.createElement(tag);
    node.className = className;
    node.textContent = text(value);
    return node;
  }

  function isolatedText(tag, className, value) {
    const node = element(tag, className, value);
    node.setAttribute("dir", "auto");
    return node;
  }

  function evidenceNotice(action, groups) {
    const notices = [];
    if (action.partial) notices.push("Partial result");
    if (action.previewTruncated) notices.push("Excerpt shortened");
    if (action.legacy) notices.push("Limited recorded details");
    if (!groups && notices.length === 0) {
      return element(
        "p",
        "conversation-tool-unrecorded",
        "No additional details were recorded.",
      );
    }
    if (notices.length === 0) return null;
    return element("p", "conversation-tool-notice", notices.join(" · "));
  }

  function actionTarget(action) {
    const target = isolatedText(
      "bdi",
      "conversation-tool-target",
      action.target,
    );
    target.title = text(action.target);
    return target;
  }

  function actionIcon(action, status) {
    if (action.skillRead) return createSkillActivityIcon(documentRoot);
    const symbol = element("span", "conversation-tool-symbol");
    symbol.setAttribute("aria-hidden", "true");
    if (status === "tool_requested") {
      symbol.textContent = "↪";
      return symbol;
    }
    const words = new Set(text(action.activityGroup?.icon || action.tool).toLowerCase().split(/[^a-z0-9]+/));
    const [name, , path] = TOOL_ICONS.find(([, tokens]) =>
      tokens.some(token => words.has(token))) ?? GENERIC_TOOL;
    symbol.dataset.icon = name;
    symbol.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
    return symbol;
  }

  function actionSummary(action, status, fileAction) {
    const summary = element("summary", "conversation-tool-summary");
    const description = element("span", "conversation-tool-description");
    description.appendChild(
      isolatedText("bdi", "conversation-tool-title", action.title),
    );
    if (fileAction) description.appendChild(fileAction);
    if (!fileAction && action.target)
      description.appendChild(actionTarget(action));
    summary.append(actionIcon(action, status), description);
    if (isRepeatedToolAction(action.count)) {
      summary.appendChild(
        element("span", "conversation-tool-count", `×${action.count}`),
      );
    }
    const missingFile = status === "failed" && action.received?.some(
      field => field.label === "Error" && field.value === "file_not_found",
    );
    summary.appendChild(isolatedText("span", "conversation-tool-status",
      missingFile ? "File not found" : action.statusLabel));
    const chevron = element("span", "conversation-tool-chevron", "⌄");
    chevron.setAttribute("aria-hidden", "true");
    summary.appendChild(chevron);
    return summary;
  }

  function isCurrentDisclosure(requestId, request, actionId, details) {
    if (requests.get(requestId) !== request) return false;
    return request.nodes.get(actionId) === details;
  }

  function actionRow(requestId, request, action) {
    const status = TOOL_STATUSES.has(action.status)
      ? action.status
      : "incomplete";
    const row = element("li", "conversation-tool-row");
    const details = element("details", `conversation-tool is-${status}`);
    details.dataset.actionId = action.id;
    if (action.activityGroup) details.dataset.activityKind = action.activityGroup.kind;
    details.classList.toggle("is-skill-read", action.skillRead === true);
    details.open = request.expanded.has(action.id);
    request.nodes.set(action.id, details);
    const fileAction = createConversationFileAction({
      documentRoot,
      requestId,
      action,
      onOpenFile,
      canOpenFile,
      isCurrentAction: () =>
        isCurrentDisclosure(requestId, request, action.id, details),
    });
    details.appendChild(actionSummary(action, status, fileAction));
    details.appendChild(actionBody(action, requestId, request, details));
    details.addEventListener("toggle", () => {
      if (!isCurrentDisclosure(requestId, request, action.id, details)) return;
      if (details.open) {
        request.expanded.add(action.id);
        return;
      }
      request.expanded.delete(action.id);
    });
    row.appendChild(details);
    return row;
  }

  function createGroup(actions, rows, expanded) {
    const first = actions[0];
    const details = element("details", "conversation-tool-group");
    details.open = expanded;
    const summary = element("summary", "conversation-tool-summary");
    const chevron = element("span", "conversation-tool-chevron", "⌄");
    chevron.setAttribute("aria-hidden", "true");
    summary.append(
      actionIcon({ tool: first.tool }),
      element("span", "conversation-tool-group-title", first.activityGroup.title),
      element("span", "conversation-tool-group-facts", groupFacts(actions)),
      chevron,
    );
    const list = element("ol", "conversation-tools-list");
    for (const action of actions) list.appendChild(rows.get(action.id));
    details.append(summary, list);
    return details;
  }

  function actionBody(action, requestId, request, details) {
    const body = element("div", "conversation-tool-body");
    if (action.intent) {
      body.appendChild(
        isolatedText("p", "conversation-tool-intent", action.intent),
      );
    }
    const groups = createConversationToolEvidence(action, {
      documentRoot,
      hideRepeatedTarget: true,
      createFileChanges: createFileChanges ? (excerpt) => createFileChanges({ requestId, action, details, excerpt,
        isCurrentAction: () => isCurrentDisclosure(requestId, request, action.id, details) }) : undefined,
    });
    if (groups) body.appendChild(groups);
    const notice = evidenceNotice(action, groups);
    if (notice) body.appendChild(notice);
    return body;
  }

  function showCommandResult(requestId, action, result) {
    const request = requests.get(requestId);
    const details = request?.nodes.get(action.id);
    if (!details || action.status !== "recorded" || action.tool !== result.tool) return;
    const { command } = action;
    if (command.executionId !== result.executionId || command.notStarted) return;
    if (command.exitCode != null && result.exitCode != null && command.exitCode !== result.exitCode) return;
    const summary = details.querySelector(".conversation-tool-summary");
    summary.querySelector(".conversation-tool-status").textContent = commandLabel({ ...result, ...command });
    const body = actionBody({ ...action, commandResult: result }, requestId, request, details);
    details.replaceChildren(summary, body);
  }

  function createNode({ requestId, actions = [], embedded = false } = {}) {
    const id = text(requestId);
    const currentRequest = requests.get(id);
    currentRequest?.nodes.clear();
    if (!canShowToolActivity(id, actions)) return null;
    const validActions = actions.filter(hasToolActionIdentity);
    if (validActions.length === 0) return null;
    const request = requestState(id);
    const section = element("section", "conversation-tools");
    section.setAttribute("aria-label", "Tool activity");
    section.dataset.requestId = id;
    if (!embedded) {
      section.appendChild(element("h3", "conversation-tools-title", "Tools"));
    }
    const list = element("ol", "conversation-tools-list");
    for (const action of validActions) {
      list.appendChild(actionRow(id, request, action));
    }
    section.appendChild(list);
    return section;
  }

  function forget(requestId) {
    requests.delete(text(requestId));
  }

  function reset() {
    requests.clear();
  }

  return { createNode, createGroup, showCommandResult, forget, reset };
}
