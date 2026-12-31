import { escapeHtml } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";
import { renderStudioHeader } from "./studio-header.js";
import { findAutomationNode, renderAutomationNodeDetails, renderAutomationTimeline } from "./timeline.js";
import { renderAutomationReport, renderAutomationStepEvidence } from "./run-report-view.js";
import { renderAutomationRunSteps } from "./run-steps-view.js";
import { renderAutomationRunHistory, runRevision } from "./run-history.js";

function runControl(snapshot, locked, current) {
  const { run, runStartPending } = snapshot;
  if (!run || run.status === "stopping") return "";
  if (["running", "pending"].includes(run.status))
    return `<button type="button" class="workspace-action automation-stop" data-action="stop">Stop run</button>`;
  if (locked || current?.status === "archived") return "";
  const disabled = runStartPending || snapshot.loading || snapshot.mutation;
  return `<button type="button" class="workspace-action" data-action="rerun"${disabled ? " disabled" : ""}${runStartPending ? ' aria-busy="true"' : ""}>
    ${workspaceIcon("restore")}${runStartPending ? "Starting…" : "Run again"}</button>`;
}

function runHeading(snapshot, locked) {
  const { run } = snapshot;
  const current = snapshot.automations.find((item) => item.id === snapshot.selectedAutomationId);
  const title = locked ? run?.definition?.title || current?.title || "Automation" : "Run report";
  const revision = runRevision(run);
  return `<header class="automation-run-heading">
    <div>${locked ? `<button type="button" class="workspace-link" data-action="return-studio">${workspaceIcon("back")}ABot Studio</button>` : ""}
      <h3 dir="auto">${escapeHtml(title)}</h3>
      <p>${run ? "Read-only run" : "Select a saved run"}${revision ? ` · Revision ${escapeHtml(revision)}` : ""}</p></div>
    <div class="automation-run-actions">
      ${!locked && run ? `<button type="button" class="workspace-link" data-action="open-chat-run">Open read-only view${workspaceIcon("open")}</button>` : ""}
      ${runControl(snapshot, locked, current)}
    </div>
  </header>`;
}

function runSteps(snapshot, locked) {
  const { run, selectedNodeId } = snapshot;
  const selected = findAutomationNode(run.definition?.body, selectedNodeId);
  const detailId = `automation-step-result-${locked ? "chat" : "studio"}-${run.id}`;
  const detail = selected ? `<section class="automation-run-detail" id="${escapeHtml(detailId)}" data-selected-step-result tabindex="-1" aria-label="Selected step result">
    ${renderAutomationStepEvidence(snapshot)}
    <details data-disclosure-id="step-configuration-${escapeHtml(selected.id)}"><summary>Step configuration</summary>${renderAutomationNodeDetails(selected, run)}</details>
  </section>` : "";
  return renderAutomationRunSteps(run, selectedNodeId, detailId, detail);
}

function workflowDiagram(run, selectedNodeId) {
  const diagram = run.definition
    ? renderAutomationTimeline(run.definition, { run, selectedNodeId })
    : `<p class="automation-empty-graph">The frozen graph is unavailable for this run.</p>`;
  return `<details class="automation-run-workflow" data-disclosure-id="run-workflow"><summary>Workflow diagram</summary>
    <section class="automation-canvas" aria-label="Run timeline">${diagram}</section>
  </details>`;
}

function runContent(snapshot, locked) {
  const { run } = snapshot;
  const tone = snapshot.error ? "error" : "";
  const message = snapshot.error || snapshot.feedback || (run ? "Run details loaded." : "Open a run to see its timeline and report.");
  return `<div class="automation-run-content">
    ${runHeading(snapshot, locked)}
    ${locked ? `<p class="automation-feedback" role="status" aria-live="polite" data-tone="${tone}">${escapeHtml(message)}</p>` : ""}
    ${run ? renderAutomationReport(run, runSteps(snapshot, locked)) : ""}
    ${run ? workflowDiagram(run, snapshot.selectedNodeId) : ""}
  </div>`;
}

export function renderAutomationRun(snapshot, { locked = false } = {}) {
  if (locked) return `<div class="automation-workspace" data-automation-view="run">${runContent(snapshot, true)}</div>`;
  return `<div class="automation-workspace workspace-sheet" data-automation-view="run">
    ${renderStudioHeader(snapshot, "runs")}
    <div class="automation-runs" role="tabpanel" id="studio-runs-panel" aria-labelledby="studio-runs-tab">
      ${renderAutomationRunHistory(snapshot)}
      ${runContent(snapshot, false)}
    </div>
  </div>`;
}
