import { displayReasoningMode } from "../../lib/reasoning-controls.js";
import { scheduleDescription } from "../../lib/schedule-presentation.js";
import { escapeHtml } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";
import { renderAutomationToolIdentity } from "./tool-identity.js";
import { renderAutomationFailure } from "./failure-presentation.js";

const MIN_BRANCH_WIDTH = 110;
const BRANCH_GAP = 16;

function graphChildren(node) {
  return Array.isArray(node?.children) ? node.children : [];
}

// Stacked steps share a lane. Each parallel group reserves its widest branches side by side.
function graphLanes(node) {
  if (node?.kind === "parallel" && Array.isArray(node.branches))
    return Math.max(1, node.branches.reduce((lanes, branch) => lanes + graphLanes(branch), 0));
  if (node?.kind === "sequence") return Math.max(1, ...graphChildren(node).map(graphLanes));
  return 1;
}

function graphWidth(lanes, width = MIN_BRANCH_WIDTH) {
  return lanes * width + (lanes - 1) * BRANCH_GAP;
}

export function findAutomationNode(root, nodeId) {
  if (!root || !nodeId) return null;
  if (root.id === nodeId) return root;
  const descendants = root.kind === "parallel" ? root.branches : root.children;
  for (const child of Array.isArray(descendants) ? descendants : []) {
    const found = findAutomationNode(child, nodeId);
    if (found) return found;
  }
  return null;
}

function nodeRunState(run, nodeId) {
  if (!Array.isArray(run?.nodes)) return null;
  return run.nodes.find((record) => record.nodeId === nodeId) || null;
}

function nodeIsRunning(node, run) {
  if (!node) return false;
  if (nodeRunState(run, node.id)?.status === "running") return true;
  const descendants = node.kind === "parallel" ? node.branches : node.children;
  return Array.isArray(descendants) && descendants.some((child) => nodeIsRunning(child, run));
}

function nodeMetadata(node) {
  if (node.kind === "agent") {
    return [node.modelProfileId || "Model not selected", displayReasoningMode(node.agentMode, node.reasoningPreference) || ""].filter(Boolean).join(" · ");
  }
  return [node.operation?.toolName, node.operation?.operationId].filter(Boolean).join(" · ") || "Operation not selected";
}

function agentMetadata(node, catalog) {
  const model = catalog?.models?.find((item) => item.id === node.modelProfileId);
  const name = model?.label || node.modelProfileId || "Model not selected";
  return `<small dir="auto" title="${escapeHtml(nodeMetadata(node))}">${escapeHtml(name)}</small>`;
}

function leafMarkup(node, context) {
  const record = nodeRunState(context.run, node.id);
  const state = context.run ? record?.status || "pending" : "draft";
  const selected = context.selectedNodeId === node.id;
  const kind = node.kind === "agent" ? "Agent" : "Tool";
  const title = node.title || (node.kind === "agent" ? "New agent" : "New tool step");
  const failure = node.onFailure === "skip" ? "Skip step on failure" : "Stop process on failure";
  const controls = selected ? ' aria-controls="studio-step-panel"' : "";
  const selection = context.editable ? ` draggable="true" aria-expanded="${selected}"${controls}` : "";
  const metadata = node.kind === "tool"
    ? renderAutomationToolIdentity(node.operation, context.catalog)
    : agentMetadata(node, context.catalog);
  const status = context.run
    ? `<small class="automation-node-status">${escapeHtml(state.replaceAll("_", " "))}</small>`
    : `<span class="sr-only">${failure}</span>`;
  return `<button type="button" class="automation-node" data-automation-node="${escapeHtml(node.id)}" data-kind="${kind.toLowerCase()}" data-state="${escapeHtml(state)}" aria-pressed="${selected}"${selection} title="${escapeHtml(title)} · ${failure}">
    ${workspaceIcon(kind.toLowerCase())}<span class="sr-only">${kind}</span>
    <span class="automation-node-copy"><strong dir="auto">${escapeHtml(title)}</strong>${metadata}${status}</span>
  </button>`;
}

function connectorMarkup(sequenceId, index, context, nextNode = null, firstStep = false) {
  if (!context.editable)
    return `<span class="automation-connector" data-active="${nodeIsRunning(nextNode, context.run)}" aria-hidden="true"></span>`;
  if (firstStep)
    return `<button type="button" class="automation-connector automation-drop-target automation-first-step" data-insert-parent="${escapeHtml(sequenceId)}" data-insert-index="${index}" aria-label="Choose a tool or agent for the first step" aria-pressed="false"><span class="automation-first-step-icon">${workspaceIcon("plus")}</span><span class="automation-first-step-copy"><strong>Add first step</strong><small data-insert-help>Choose from Tools or Agents, or drag here</small></span></button>`;
  return `<button type="button" class="automation-connector automation-drop-target" data-insert-parent="${escapeHtml(sequenceId)}" data-insert-index="${index}" aria-label="Add step at position ${index + 1}" aria-pressed="false"><span>${workspaceIcon("plus")}</span></button>`;
}

function sequenceMarkup(sequence, context, branch = false) {
  const children = graphChildren(sequence);
  const first = connectorMarkup(sequence.id, 0, context, children[0], !branch && !children.length);
  const steps = children.map((child, index) => {
    const markup = child.kind === "parallel" ? parallelMarkup(child, context) : leafMarkup(child, context);
    return `<div class="automation-sequence-item" data-graph-item="${escapeHtml(child.id)}" data-graph-kind="${escapeHtml(child.kind)}">${markup}</div>${connectorMarkup(sequence.id, index + 1, context, children[index + 1])}`;
  }).join("");
  return `<div class="automation-sequence${branch ? " automation-branch-sequence" : ""}">${first}${steps}</div>`;
}

function parallelMarkup(group, context) {
  const branches = Array.isArray(group.branches) ? group.branches : [];
  const lanes = branches.map(graphLanes);
  const total = Math.max(1, lanes.reduce((sum, count) => sum + count, 0));
  const grid = lanes.map((count) => `minmax(0,${count}fr)`).join(" ");
  const layout = `grid-template-columns:${grid};min-width:${graphWidth(total)}px;max-width:${graphWidth(total, 256)}px;--branch-gap:${BRANCH_GAP}px;--lanes:${total};--first-lanes:${lanes[0] || 1};--last-lanes:${lanes.at(-1) || 1}`;
  return `<div class="automation-parallel" role="group" aria-label="Parallel steps, all branches join before continuing">
    <span class="automation-fork" aria-hidden="true">Parallel</span>
    <div class="automation-branches-viewport" data-branches-for="${escapeHtml(group.id)}"><div class="automation-branches" style="${layout}">${branches.map((branch, index) =>
      `<div class="automation-branch" role="group" aria-label="Branch ${index + 1} of ${branches.length}">${sequenceMarkup(branch, context, true)}</div>`
    ).join("")}</div></div>
    <div class="automation-join">Join<span class="sr-only"> after every branch</span></div>
  </div>`;
}

function triggerLabel(trigger) {
  if (trigger?.kind === "folder") return "New files";
  if (trigger?.kind !== "schedule") return "Manual";
  if (trigger.schedule?.kind === "weekly" && !Array.isArray(trigger.schedule.weekdays)) return "Weekly";
  return scheduleDescription(trigger);
}

function triggerMarkup(trigger, editable) {
  const icon = trigger?.kind === "folder" ? "folder" : "clock";
  const content = `${workspaceIcon(icon)}<span class="automation-node-copy"><strong dir="auto">${escapeHtml(triggerLabel(trigger))}</strong><small>Trigger</small></span>`;
  if (!editable) return `<div class="automation-origin">${content}</div>`;
  return `<button type="button" class="automation-origin" data-action="show-settings">${content}</button>`;
}

function cameraToolbar(actions = "") {
  return `<div class="automation-camera-toolbar">
    <div class="automation-camera-controls" role="group" aria-label="Workflow zoom">
      <button type="button" data-camera-key="-" aria-label="Zoom out">${workspaceIcon("minus")}</button>
      <button type="button" data-camera-key="0" aria-label="Reset zoom" data-camera-level aria-live="polite">100%</button>
      <button type="button" data-camera-key="+" aria-label="Zoom in">${workspaceIcon("plus")}</button>
    </div>${actions}
  </div>`;
}

export function renderAutomationTimeline(definition, options = {}) {
  const body = definition?.body;
  if (!body || body.kind !== "sequence") return `<p class="automation-empty-graph">No steps have been added.</p>`;
  const context = { run: options.run || null, selectedNodeId: options.selectedNodeId || "", editable: options.editable === true, catalog: options.catalog };
  const timeline = `<div class="automation-timeline${context.editable ? " automation-camera-scene" : ""}" data-mode="${context.run ? "run" : "editor"}"${context.editable ? ` data-camera-scene data-scene-min-width="${graphWidth(graphLanes(body))}"` : ""}>
    ${triggerMarkup(definition.trigger, context.editable)}
    ${sequenceMarkup(body, context)}
    <div class="automation-finish">${workspaceIcon("report")}Final report</div>
  </div>`;
  if (!context.editable) return timeline;
  return `<div class="automation-camera">${cameraToolbar(options.actions)}<div class="automation-camera-viewport" data-camera-viewport tabindex="0" aria-label="Workflow canvas. Use the mouse wheel or plus and minus keys to zoom, drag empty space to pan, and press zero to reset.">${timeline}</div></div>`;
}

export function renderAutomationNodeDetails(node, run = null) {
  if (!node) return `<div class="automation-inspector-empty">Select a step to see its details.</div>`;
  const record = nodeRunState(run, node.id);
  const operation = node.kind === "tool"
    ? `<dt>Operation</dt><dd>${escapeHtml(nodeMetadata(node))}</dd>`
    : `<dt>Model</dt><dd>${escapeHtml(node.modelProfileId || "Not selected")}</dd><dt>Role</dt><dd>${escapeHtml(displayReasoningMode(node.agentMode, node.reasoningPreference) || "Not selected")}</dd>`;
  const prompt = node.kind === "agent" && node.prompt
    ? `<div class="automation-inspector-prompt"><strong>Prompt</strong><p dir="auto">${escapeHtml(node.prompt)}</p></div>`
    : "";
  const error = record?.errorCode
    ? `${renderAutomationFailure(record.errorCode, run)}<details class="automation-effect-diagnostics"><summary>Technical error</summary><code>${escapeHtml(record.errorCode)}</code></details>`
    : "";
  return `<div class="automation-inspector-summary"><h3 dir="auto">${escapeHtml(node.title || "Untitled step")}</h3>
    <dl><dt>Type</dt><dd>${node.kind === "agent" ? "Agent" : "Tool"}</dd>${operation}
    <dt>Failure</dt><dd>${node.onFailure === "skip" ? "Skip step" : "Stop process"}</dd>
    ${run ? `<dt>Status</dt><dd>${escapeHtml(record?.status || "Pending")}</dd>` : ""}</dl>${prompt}${error}</div>`;
}
