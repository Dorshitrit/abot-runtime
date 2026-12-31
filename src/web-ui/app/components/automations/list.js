import { escapeHtml, formatTime } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";

function isAutomationDraft(item) {
  return !item.publishedRevision;
}

function automationStatus(item) {
  if (item.status === "archived") return "Archived";
  if (isAutomationDraft(item)) return "Draft";
  if (item.status === "active") return "Active";
  return "Paused";
}

function automationUpdatedTime(item) {
  const timestamp = Date.parse(item.updatedAt);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function renderAutomationRow(item) {
  const status = automationStatus(item);
  const updatedAt = formatTime(item.updatedAt) || "—";
  const revisions = [`Draft ${item.draftRevision || 0}`];
  if (item.publishedRevision) revisions.push(`Published ${item.publishedRevision}`);
  revisions.push(item.latestRunId ? "Has runs" : "No runs yet");
  return `<button type="button" class="automation-library-row automation-list-item" data-select-automation="${escapeHtml(item.id)}">
    ${workspaceIcon("workflow")}
    <span class="automation-library-copy">
      <strong dir="auto">${escapeHtml(item.title || "ABot Automation")}</strong>
      <span>${escapeHtml(revisions.join(" · "))}</span>
    </span>
    <span class="automation-list-state" data-state="${status.toLowerCase()}">${status}</span>
    <small class="automation-list-updated"><span class="sr-only">Last edited </span>${escapeHtml(updatedAt)}</small>
    ${workspaceIcon("down")}
  </button>`;
}

function renderAutomationGroup(entries, name, title) {
  if (!entries.length) return "";
  return `<section class="automation-list-group" data-automation-list-group="${name}" aria-labelledby="automation-${name}-title">
    <h4 id="automation-${name}-title">${title} <span>${entries.length}</span></h4>
    ${entries.map(renderAutomationRow).join("")}
  </section>`;
}

function renderAutomationEntries(entries, archived) {
  const empty = archived ? "No archived automations." : "Create your first automation or choose a template.";
  if (!entries.length) return `<div class="automation-empty">${empty}</div>`;
  if (archived) return renderAutomationGroup(entries, "archived", "Archived");
  const published = entries.filter((item) => !isAutomationDraft(item));
  const drafts = entries.filter(isAutomationDraft);
  return renderAutomationGroup(published, "published", "Published")
    + renderAutomationGroup(drafts, "drafts", "Drafts");
}

function renderListFeedback(snapshot, count) {
  const message = snapshot.error || (snapshot.loading ? "Loading automations…" : "");
  const label = message || `${count} ${count === 1 ? "automation" : "automations"}`;
  return `<p class="${message ? "automation-feedback" : "sr-only"}" role="status" aria-live="polite" data-tone="${snapshot.error ? "error" : ""}">${escapeHtml(label)}</p>`;
}

export function renderAutomationList(snapshot, { archived = false } = {}) {
  const all = Array.isArray(snapshot.automations) ? snapshot.automations : [];
  const entries = all.filter((item) => (item.status === "archived") === archived)
    .sort((left, right) => automationUpdatedTime(right) - automationUpdatedTime(left));
  const archivedCount = all.filter((item) => item.status === "archived").length;
  return `<section class="automation-list-panel" aria-label="Automations">
    <div class="automation-list-toolbar">
      <div class="automation-list-filters" role="group" aria-label="Automation status">
        <button type="button" class="workspace-link" data-automation-list-filter="current" aria-pressed="${!archived}">Current</button>
        <button type="button" class="workspace-link" data-automation-list-filter="archived" aria-pressed="${archived}">Archived${archivedCount ? ` · ${archivedCount}` : ""}</button>
      </div>
      <button type="button" class="workspace-link" data-action="refresh" aria-label="Refresh automations" title="Refresh automations">${workspaceIcon("refresh")}</button>
    </div>
    ${renderListFeedback(snapshot, entries.length)}
    ${renderAutomationEntries(entries, archived)}
  </section>`;
}
