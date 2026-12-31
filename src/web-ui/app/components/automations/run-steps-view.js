import { escapeHtml } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";

export function workflowSteps(node) {
  if (!node) return [];
  if (node.kind === "tool" || node.kind === "agent") return [node];
  const children = node.kind === "parallel" ? node.branches : node.children;
  return (Array.isArray(children) ? children : []).flatMap(workflowSteps);
}

/** Preserve workflow order while showing the recorded state of each step. */
export function renderAutomationRunSteps(run, selectedNodeId, detailId, detail = "") {
  const states = new Map((run.nodes || run.report?.nodeResults || []).map((node) => [node.nodeId, node]));
  const steps = workflowSteps(run.definition?.body);
  if (!steps.length) return "";
  return `<section class="automation-run-steps" aria-label="Run steps"><h4>Steps</h4>
    <ol class="automation-run-step-list">${steps.map((node) => {
      const state = states.get(node.id)?.status || "pending";
      return `<li><button type="button" data-automation-node="${escapeHtml(node.id)}" data-state="${escapeHtml(state)}" aria-pressed="${node.id === selectedNodeId}" aria-controls="${escapeHtml(detailId)}">
        ${workspaceIcon(node.kind)}
        <span class="automation-run-step-copy"><strong dir="auto">${escapeHtml(node.title || "Untitled step")}</strong>
          <small>${node.kind === "agent" ? "Agent" : "Tool"} · ${escapeHtml(state.replaceAll("_", " "))}</small></span>
        ${workspaceIcon("down")}</button>
        ${node.id === selectedNodeId ? detail : ""}</li>`;
    }).join("")}</ol>
    ${detail ? "" : `<p class="automation-muted" id="${escapeHtml(detailId)}">Choose a step to explore its saved result.</p>`}
  </section>`;
}

/** Only a deliberate result-selection action moves focus; live refresh never does. */
export function focusSelectedAutomationStep(root) {
  const detail = root.querySelector("[data-selected-step-result]");
  if (!detail) return;
  detail.scrollTop = 0;
  detail.focus({ preventScroll: true });
}
