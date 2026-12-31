import { escapeHtml } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";
import { renderAutomationTemplateGallery } from "./template-gallery.js";

const tabs = ["studio", "templates"];

export function automationLibraryTabForKey(key, index) {
  if (key === "Home") return tabs[0];
  if (key === "End") return tabs.at(-1);
  if (key === "ArrowRight") return tabs[(index + 1) % tabs.length];
  if (key === "ArrowLeft") return tabs[(index + tabs.length - 1) % tabs.length];
  return "";
}

function renderLibraryActions() {
  return `<div class="automation-library-actions">
    <button type="button" class="workspace-link" data-action="describe">${workspaceIcon("chat")}Build with ABot</button>
    <button type="button" class="workspace-action primary-button" data-action="create">${workspaceIcon("plus")}New automation</button>
  </div>`;
}

export function renderAutomationLibraryTabs(snapshot, studioMarkup, activeTab = "studio") {
  const selected = tabs.includes(activeTab) ? activeTab : "studio";
  const detail = Boolean(snapshot.selectedAutomationId);
  const tabButton = (name, label) => `<button id="automation-${name}-tab" class="view-tab" type="button" role="tab"
    data-automation-library-tab="${name}" aria-controls="automation-${name}-panel"
    aria-selected="${selected === name}" tabindex="${selected === name ? 0 : -1}">${label}</button>`;
  return `<div class="automation-workspace-content${detail ? "" : " workspace-sheet automation-library"}">
    <div class="view-tabs-bar"${detail ? " hidden" : ""}>
      <nav class="view-tabs-list" role="tablist" aria-label="ABot Studio views">
        ${tabButton("studio", "Automations")}${tabButton("templates", "Templates")}
      </nav>
      ${detail ? "" : renderLibraryActions()}
    </div>
    <div id="automation-studio-panel" class="view-tab-panel" role="tabpanel" aria-labelledby="automation-studio-tab" tabindex="0" data-automation-library-panel="studio"${selected === "studio" ? "" : " hidden"}>${studioMarkup}</div>
    <div id="automation-templates-panel" class="view-tab-panel" role="tabpanel" aria-labelledby="automation-templates-tab" tabindex="0" data-automation-library-panel="templates"${selected === "templates" ? "" : " hidden"}>
      ${snapshot.error ? `<p class="automation-feedback" data-tone="error" role="status">${escapeHtml(snapshot.error)}</p>` : ""}
      ${renderAutomationTemplateGallery(snapshot)}
    </div>
  </div>`;
}

export function activateAutomationLibraryTab(root, name, { focus = false } = {}) {
  if (!tabs.includes(name)) return false;
  for (const tabName of tabs) {
    const button = root.querySelector(`[data-automation-library-tab="${tabName}"]`);
    const panel = root.querySelector(`[data-automation-library-panel="${tabName}"]`);
    if (!button || !panel) return false;
    const active = tabName === name;
    button.setAttribute("aria-selected", String(active));
    button.setAttribute("tabindex", active ? "0" : "-1");
    panel.hidden = !active;
    if (focus && active) button.focus();
  }
  return true;
}
