import { escapeHtml } from "../../lib/text-format.js";
import { renderAutomationDraftRecovery } from "./draft-recovery-actions.js";
import { renderAutomationEditorIcon } from "./editor-action-icons.js";

function editorAction(action, label, icon, { className = "", disabled = false, busy = false, title = "" } = {}) {
  return `<button type="button" class="automation-editor-action ${className}" data-action="${action}"${disabled ? " disabled" : ""}${busy ? ' aria-busy="true"' : ""}${title ? ` title="${escapeHtml(title)}"` : ""}>${renderAutomationEditorIcon(icon)}<span>${label}</span></button>`;
}

function renderDraftActions() {
  return `<div class="automation-editor-action-group" role="group" aria-label="Draft actions">
    ${editorAction("validate", "Check", "check", { title: "Check the draft before publishing" })}
    ${editorAction("publish", "Publish", "publish", { className: "automation-primary", title: "Publish this draft for future runs" })}
  </div>`;
}

function renderExecutionActions(snapshot, current, runUnavailable, activateUnavailable) {
  const active = current.status === "active";
  const toggleTitle = active ? "Pause automatic triggers" : "Enable automatic triggers for the published version";
  const runPending = Boolean(snapshot.runStartPending);
  const runActionDisabled = runUnavailable || runPending || snapshot.loading || Boolean(snapshot.mutation);
  return `<div class="automation-editor-action-group automation-editor-execution" role="group" aria-label="Execution actions">
    <span class="automation-editor-state" data-state="${active ? "active" : "paused"}">${active ? "Active" : "Paused"}</span>
      ${editorAction("toggle-active", active ? "Pause" : "Activate", active ? "pause" : "activate", {
        className: active ? "automation-editor-pause" : "automation-editor-activate", disabled: activateUnavailable,
        title: activateUnavailable ? current.activateUnavailableReason || "Activation unavailable"
          : toggleTitle })}
      ${editorAction("run", runPending ? "Starting…" : `Run v${escapeHtml(current.publishedRevision)}`, "run", {
        disabled: runActionDisabled, busy: runPending,
        title: runUnavailable ? current.runUnavailableReason || "Run unavailable" : "Run now · Published version only" })}
    </div>`;
}

function renderArchiveAction(published, canDeleteDraft) {
  if (published) return editorAction("archive", "Archive automation", "archive", { className: "automation-editor-archive" });
  if (canDeleteDraft) return editorAction("delete-draft", "Delete draft", "delete", { className: "automation-stop" });
  return "";
}

function renderManagementActions(snapshot, published, canDeleteDraft) {
  const archive = renderArchiveAction(published, canDeleteDraft);
  const archiveNote = published ? "Pause its schedule and move it to the archive. Runs and reports stay available." : "Permanently remove this unpublished draft.";
  return `<details class="automation-editor-management"><summary aria-label="Manage automation" title="Manage automation">${renderAutomationEditorIcon("manage")}</summary>
    <div class="automation-editor-management-body">
      ${editorAction("describe", "Build with ABot", "build")}
      ${editorAction("templates", "Browse templates", "templates")}
      <div class="automation-editor-action-group" role="group" aria-label="Draft recovery">
        <div class="automation-actions">${renderAutomationDraftRecovery(snapshot)}</div>
      </div>
      ${archive ? `<div class="automation-editor-archive-group"><div class="automation-actions">${archive}</div>
        <p>${archiveNote}</p></div>` : ""}
    </div></details>`;
}

export function renderAutomationEditorActions(snapshot, { current, canDeleteDraft, runUnavailable, activateUnavailable }) {
  if (current?.status === "archived") {
    return `<div class="automation-editor-actionbar automation-actions">${editorAction("restore", "Restore automation", "restore", { className: "automation-primary" })}</div>`;
  }
  const published = Boolean(current?.publishedRevision);
  return `<div class="automation-editor-actionbar" aria-label="Automation actions">
    <div class="automation-editor-draft">${renderDraftActions()}${renderManagementActions(snapshot, published, canDeleteDraft)}</div>
    ${published ? renderExecutionActions(snapshot, current, runUnavailable, activateUnavailable) : ""}
  </div>`;
}
