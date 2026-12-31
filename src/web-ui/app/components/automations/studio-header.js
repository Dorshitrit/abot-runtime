import { escapeHtml } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";
import { renderAutomationEditorActions } from "./editor-actions.js";

function studioTabs(active, count) {
  const tabs = [["workflow", "Workflow", "editor"], ["settings", "Settings", "show-settings"], ["runs", "Runs", "show-runs"]];
  return `<div class="view-tabs-bar"><div class="view-tabs-list" role="tablist" aria-label="Automation">
    ${tabs.map(([id, label, action]) => `<button type="button" class="view-tab" role="tab" id="studio-${id}-tab"
      data-studio-tab="${id}" data-action="${action}" aria-selected="${active === id}" tabindex="${active === id ? 0 : -1}"
      ${active === id ? `aria-controls="studio-${id}-panel"` : ""}>${label}${id === "runs" ? `<small>${escapeHtml(count)}</small>` : ""}</button>`).join("")}
  </div></div>`;
}

function studioRevision(snapshot, current, archived) {
  const draft = snapshot.draft?.revision;
  const published = current?.publishedRevision;
  return [draft && `Draft ${draft}`, published ? `Published ${published}` : "Not published", archived && "Archived"]
    .filter(Boolean).join(" · ");
}

export function renderStudioHeader(snapshot, active) {
  const current = snapshot.automations.find((item) => item.id === snapshot.selectedAutomationId);
  const archived = current?.status === "archived" || Boolean(snapshot.draft?.archivedAt);
  const runs = active === "runs";
  const definition = runs ? snapshot.run?.definition : snapshot.draft?.definition;
  const title = definition?.title || current?.title || "ABot Automation";
  const published = Boolean(current?.publishedRevision);
  const runUnavailable = published && current.canRun === false;
  const activateUnavailable = published && current.status !== "active" && current.canActivate === false;
  const editorState = archived ? { ...current, status: "archived" } : current;
  const controls = runs ? "" : renderAutomationEditorActions(snapshot, {
    current: editorState,
    canDeleteDraft: current && !snapshot.publishedDefinition, runUnavailable, activateUnavailable,
  });
  const unavailable = !runs && !archived && (runUnavailable || activateUnavailable);
  const reason = unavailable ? current.runUnavailableReason || current.activateUnavailableReason || "This automation cannot start yet." : "";
  const note = !runs && archived ? "Archived. Restore to edit or run it. Reports remain available." : "";
  return `<header class="studio-header">
    <div class="studio-heading">
      <button type="button" class="workspace-link" data-action="back">${workspaceIcon("back")}All automations</button>
      <h3 dir="auto">${escapeHtml(title)}</h3>
      ${runs ? "" : `<p>${escapeHtml(studioRevision(snapshot, current, archived))}</p>`}
    </div>
    ${studioTabs(active, snapshot.runs?.length || 0)}${controls}
  </header>
  ${reason ? `<p class="automation-action-note" role="status">${escapeHtml(reason)}</p>` : ""}
  <p class="automation-feedback" role="status" aria-live="polite" data-tone="${snapshot.error ? "error" : ""}">${escapeHtml(snapshot.error || snapshot.feedback || note)}</p>`;
}
