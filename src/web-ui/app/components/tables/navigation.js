import { bindViewTabControls } from "../view-tabs.js";
import { workspaceIcon } from "../workspace-icon.js";
import { icon, iconButton } from "./controls.js";

function toolbarActions({ page, query, structure }) {
  if (structure || !page) return "";
  if (query.kind === "rows") return `${iconButton("refresh", "sync", "Refresh rows")}
    <button class="workspace-action" type="button" data-do="structure">${icon("settings")}Edit table</button>
    ${iconButton("delete-table", "trash", "Delete table")}`;
  if (query.kind === "notes") return iconButton("refresh", "sync", "Refresh Agent Notes");
  if (query.kind === "trash") return iconButton("refresh", "sync", "Refresh trash");
  return `${iconButton("refresh", "sync", "Refresh tables")}
    <button type="button" class="workspace-action primary-button" data-do="structure">${workspaceIcon("plus")}New table</button>`;
}

// Selection follows the controller's confirmed query, including cancelled draft discards.
export function createTablesNavigation(root, panel, actions) {
  root.innerHTML = `<div class="view-tabs-list" role="tablist" aria-label="Tables views">
      <button class="view-tab" type="button" role="tab" id="tables-catalog-tab" aria-controls="tablesView" data-do="catalog"><span data-tables-parent hidden>${workspaceIcon("back")}</span>All tables</button>
      <button class="view-tab" type="button" role="tab" id="tables-notes-tab" aria-controls="tablesView" data-do="notes"
        title="System table for future chats">Agent Notes<span class="sr-only"> · System table</span></button>
      <button class="view-tab" type="button" role="tab" id="tables-trash-tab" aria-controls="tablesView" data-do="trash">Trash</button>
    </div><div class="tables-actions" data-view-actions></div>`;
  const tabs = Array.from(root.querySelectorAll('[role="tab"]'));
  const toolbar = root.querySelector("[data-view-actions]");
  let previous;
  let current;
  bindViewTabControls(tabs, async (tab, keyboard) => {
    if (root.inert || current === tab.dataset.do) return;
    const doc = tab.ownerDocument;
    await actions.navigate({ kind: tab.dataset.do });
    if (!keyboard) return;
    if (doc.activeElement !== doc.body && !tabs.includes(doc.activeElement)) return;
    tabs.find(button => button.getAttribute("aria-selected") === "true")?.focus({ preventScroll: true });
  });

  function render(state) {
    const view = state.structure ? "structure" : state.query.kind;
    const next = toolbarActions(state);
    if (current === view && previous === next) return;
    current = view;
    const active = current === "notes" || current === "trash" ? current : "catalog";
    root.querySelector("[data-tables-parent]").hidden = current !== "structure" && current !== "rows";
    panel.setAttribute("aria-labelledby", `tables-${active}-tab`);
    for (const tab of tabs) {
      const selected = tab.dataset.do === active;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    toolbar.innerHTML = next;
    previous = next;
  }

  return { render };
}
