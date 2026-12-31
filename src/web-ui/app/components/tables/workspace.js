import { cellValue, draftOptions } from "../../lib/tables-drafts.js";
import { icon, option, pageSize } from "./controls.js";
import { renderCatalog, renderTrash } from "./catalog.js";
import { renderDetail, filterInputs } from "./grid.js";
import { renderStructure } from "./structure.js";
import { renderNotes } from "./notes.js";
import { handlePreferenceInput } from "../agent-note-preferences.js";
import { createTablesNavigation } from "./navigation.js";

export function mountTablesWorkspace(dom, documentRoot) {
  const button = documentRoot.createElement("button");
  button.id = "tablesWorkspaceButton";
  button.className = "rail-button";
  button.type = "button";
  button.title = "Tables";
  button.setAttribute("aria-label", "Open Tables");
  button.setAttribute("aria-controls", "tablesWorkspacePanel");
  button.innerHTML = `<span class="rail-icon" aria-hidden="true">${icon("table")}</span><span class="rail-button-label">Tables</span>`;
  dom.skillsWorkspaceButton.after(button);
  const panel = documentRoot.createElement("section");
  panel.id = "tablesWorkspacePanel";
  panel.className = "workspace-page-panel tables-panel";
  panel.inert = true;
  panel.hidden = true;
  panel.setAttribute("aria-hidden", "true");
  panel.setAttribute("aria-labelledby", "tablesWorkspaceTitle");
  panel.innerHTML = `<header class="workspace-page-header">
      <div class="workspace-page-heading"><h2 id="tablesWorkspaceTitle">Tables</h2></div>
      <button type="button" class="workspace-page-back" data-tables-close>Back to chat</button></header>
    <div class="workspace-page-body">
      <div class="workspace-sheet tables-sheet" data-tables-root></div>
    </div>`;
  dom.app.append(panel);
  Object.assign(dom, { tablesWorkspacePanel: panel, tablesWorkspaceButton: button,
    closeTablesWorkspaceButton: panel.querySelector("[data-tables-close]"), tablesRoot: panel.querySelector("[data-tables-root]") });
}

function workspaceContent(state) {
  if (state.structure) return renderStructure(state);
  if (!state.page && state.loading) return "";
  if (!state.page) return '<button data-do="catalog">Reload tables</button>';
  if (state.query.kind === "trash") return renderTrash(state);
  if (state.query.kind === "rows") return renderDetail(state);
  return renderCatalog(state);
}

function editSummary({ pending, structure, edits, notesDraft }) {
  if (pending) return "The result of this save is unknown.";
  if (notesDraft) return "Agent Notes";
  if (structure) return "Table settings";
  const count = [...edits.patches.keys()].filter(id => !edits.removed.has(id)).length;
  return [count && `${count} edited`, edits.added.length && `${edits.added.length} new`,
    edits.removed.size && `${edits.removed.size} to remove`].filter(Boolean).join(" · ");
}

function saveLabel({ saving, pending, structure, page }) {
  if (saving) return "Saving…";
  if (pending) return "Retry save";
  if (structure && !page?.table) return "Create table";
  return "Save changes";
}

function markInvalidCell(display, { invalidCell, error }) {
  if (!invalidCell) return;
  const field = Array.from(display.querySelectorAll("[data-cell]")).find(input =>
    input.dataset.record === invalidCell.rowId && input.dataset.cell === invalidCell.columnId);
  if (!field) return;
  const feedback = display.ownerDocument.createElement("span");
  feedback.id = "tables-cell-error";
  feedback.className = "tables-cell-error";
  feedback.textContent = error;
  field.closest("td").append(feedback);
  field.setAttribute("aria-invalid", "true");
  field.setAttribute("aria-describedby", feedback.id);
  field.focus();
}

export function createTablesWorkspace({ root, actions }) {
  root.innerHTML = `<div class="view-tabs-bar" data-tables-navigation></div>
    <section class="tables-access" data-tables-access aria-labelledby="tablesAccessTitle" hidden></section>
    <div class="tables-workspace">
      <div class="tables-feedback" role="status" hidden></div>
      <div class="tables-feedback" role="alert" hidden></div>
      <div id="tablesView" role="tabpanel" data-display></div>
      <footer class="tables-line" hidden><span data-summary></span>
        <div class="tables-actions"><button class="workspace-action" data-do="discard">Discard</button>
          <button data-do="save" class="workspace-action primary-button">Save changes</button></div>
      </footer>
    </div>`;
  const display = root.querySelector("[data-display]");
  const navigation = root.querySelector("[data-tables-navigation]");
  const tabs = createTablesNavigation(navigation, display, actions);
  const status = root.querySelector('[role="status"]');
  const error = root.querySelector('[role="alert"]');
  const footer = root.querySelector("footer");
  const save = root.querySelector('[data-do="save"]');
  const discard = root.querySelector('[data-do="discard"]');
  const summary = root.querySelector("[data-summary]");
  let current;
  let markup;
  function render(state, incremental = false) {
    if (current?.invalidCell) {
      const previous = display.querySelector('[aria-invalid="true"]');
      previous?.removeAttribute("aria-invalid");
      previous?.removeAttribute("aria-describedby");
      display.querySelector(".tables-cell-error")?.remove();
    }
    current = state;
    status.textContent = state.loading ? "Loading tables…" : state.notice;
    status.hidden = !status.textContent;
    error.textContent = state.error;
    error.hidden = !state.error;
    const cleanNotes = Boolean(state.notesEditor && !state.dirty);
    footer.hidden = !state.structure && !state.dirty && !cleanNotes;
    summary.textContent = cleanNotes ? "All changes saved" : editSummary(state);
    save.textContent = saveLabel(state);
    save.disabled = cleanNotes || Boolean(state.notesEditor?.tooLong);
    discard.disabled = cleanNotes;
    footer.inert = state.saving || state.loading;
    display.inert = footer.inert || Boolean(state.pending);
    navigation.inert = display.inert;
    tabs.render(state);
    if (state.notesEditor) {
      markup = undefined;
      display.dataset.table = "";
      return renderNotes(display, state.notesEditor, incremental);
    }
    if (incremental) {
      markup = undefined;
      return;
    }
    const next = workspaceContent(state);
    if (markup === next) return markInvalidCell(display, state);
    const position = display.querySelector(".tables-grid-scroll");
    const retain = display.dataset.table === state.page?.table?.id;
    const togglingFields = display.querySelector(".tables-fields")?.closest("details")?.open;
    display.innerHTML = next;
    display.dataset.table = state.page?.table?.id ?? "";
    markup = next;
    const fields = display.querySelector(".tables-fields")?.closest("details");
    if (fields && togglingFields) fields.open = true;
    const updated = display.querySelector(".tables-grid-scroll");
    if (retain && position && updated) {
      updated.scrollLeft = position.scrollLeft;
      updated.scrollTop = position.scrollTop;
    }
    markInvalidCell(display, state);
  }
  function changeView(options) {
    if (current.query.kind === "catalog") return actions.navigate({ kind: "catalog", ...options });
    return actions.navigate({ ...current.query, offset: 0, ...options });
  }
  function sort(columnId) {
    const previous = current.query.sort;
    if (previous?.columnId !== columnId) return changeView({ sort: { columnId, direction: "asc" } });
    if (previous.direction === "asc") return changeView({ sort: { columnId, direction: "desc" } });
    return changeView({ sort: undefined });
  }
  function expand(button) {
    actions.beginExpandedEdit();
    const target = button.closest("td").querySelector("textarea");
    const dialog = root.ownerDocument.createElement("dialog");
    dialog.className = "tables-dialog";
    dialog.innerHTML = `<form method="dialog"><label><span></span><textarea dir="auto" maxlength="65536" rows="12"></textarea></label>
      <div class="tables-actions"><button value="cancel">Cancel</button><button class="primary-button" value="apply">Apply</button></div></form>`;
    const input = dialog.querySelector("textarea");
    dialog.querySelector("span").textContent = target.getAttribute("aria-label");
    input.value = target.value;
    dialog.addEventListener("keydown", event => event.stopPropagation());
    dialog.addEventListener("close", () => {
      if (dialog.returnValue === "apply" && target.isConnected) {
        target.value = input.value;
        editCell(target);
      }
      dialog.remove();
    });
    root.append(dialog);
    dialog.showModal();
  }
  function editCell(input) {
    const { cell, record, type } = input.dataset;
    actions.editCell(record, cell, cellValue(type, input.value));
    const modified = Object.hasOwn(current.edits.patches.get(record) ?? {}, cell);
    input.closest("td").className = modified ? "tables-changed" : "";
  }
  function edit(input) {
    if (handlePreferenceInput(input, actions)) return;
    if (input.dataset.notes) return actions.editNotes(input.dataset.notes, input.value);
    if (input.dataset.cell) return editCell(input);
    if (input.dataset.field) actions.structureField(input.dataset.column, input.dataset.field, input.value);
    if (input.dataset.field !== "name" || input.dataset.column === undefined) return;
    const heading = display.querySelector(`[data-heading="${input.dataset.column}"]`)?.querySelector("bdi");
    if (heading) heading.textContent = input.value.trim() || "Column " + (Number(input.dataset.column) + 1);
  }
  function refreshFilter(form) {
    const { columnId, operator } = form.elements;
    const column = current.page.table.columns.find(item => item.id === columnId.value);
    form.querySelector("[data-filter-type]").innerHTML = filterInputs(column, operator.value);
  }

  const commands = {
    refresh: () => actions.navigate(current.query),
    catalog: () => actions.navigate({ kind: "catalog" }),
    open: ({ id, row }) => actions.navigate({ kind: "rows", tableId: id, ...(row ? { rowId: row } : {}) }),
    matches: ({ id }) => actions.navigate({ kind: "rows", tableId: id, search: current.query.search }),
    save: () => {
      if (display.querySelector("[data-schema]")?.reportValidity() === false) return;
      for (const input of display.querySelectorAll("[data-cell]")) {
        if (input.validity?.valid === false) return input.reportValidity();
      }
      return actions.save();
    },
    discard: () => actions.navigate(current.query),
    structure: () => {
      actions.editStructure();
      display.querySelector('[data-field="name"]')?.focus();
    },
    "delete-table": () => actions.deleteTable(),
    "add-row": () => {
      actions.addRow();
      display.querySelector("tbody tr:last-child [data-cell]")?.focus();
    },
    "remove-row": ({ row }) => actions.toggleRemoval(row),
    "clear-search": () => changeView({ search: undefined }),
    "clear-view": () => actions.navigate({ kind: "rows", tableId: current.query.tableId }),
    "remove-filter": ({ index }) => {
      const next = current.query.filters.filter((_, i) => i !== Number(index));
      return changeView({ filters: next.length ? next : undefined });
    },
    sort: ({ id }) => sort(id),
    prev: () => changeView({ offset: Math.max(0, current.query.offset - pageSize) }),
    next: () => changeView({ offset: (current.query.offset ?? 0) + pageSize }),
  };
  root.addEventListener("click", event => {
    const button = event.target.closest?.("[data-do]");
    if (!button || button.disabled || button.getAttribute("role") === "tab") return;
    const { do: action, index } = button.dataset;
    if (action === "expand") return expand(button);
    if (["up", "down", "add", "remove"].includes(action)) return actions.arrangeColumn(Number(index), action);
    if (["restore", "purge"].includes(action)) return void actions.trashAction(Number(index), action);
    void commands[action]?.(button.dataset);
  });
  root.addEventListener("input", ({ target }) => {
    if (target.tagName !== "SELECT") edit(target);
  });
  root.addEventListener("change", ({ target }) => {
    if (target.dataset.visibility) {
      const last = current.page.table.columns.filter(column => !current.hidden.has(column.id)).length === 1;
      if (!target.checked && last) { target.checked = true; return; }
      return actions.toggleColumn(target.dataset.visibility);
    }
    if (target.hasAttribute("data-sum")) return void changeView({ sumColumnId: target.value || undefined, groupColumnId: undefined });
    if (target.hasAttribute("data-group")) return void changeView({ groupColumnId: target.value || undefined });
    if (["operator", "columnId"].includes(target.name)) {
      if (target.name === "columnId") target.form.elements.operator.value = "eq";
      return refreshFilter(target.form);
    }
    if (target.dataset.field === "options") {
      const choices = current.structure?.columns[target.dataset.column];
      if (!choices) return;
      const allowed = draftOptions(choices.options);
      for (const select of display.querySelectorAll("select[data-cell]")) {
        if (select.dataset.cell !== choices.key) continue;
        const row = current.edits.added.find(item => item.id === select.dataset.record);
        const selected = row?.values[choices.key];
        select.innerHTML = option("", "—", selected) + allowed.map(value => option(value, value, selected)).join("");
      }
    }
    if (target.tagName === "SELECT") edit(target);
  });
  root.addEventListener("submit", event => {
    const form = event.target;
    if (form.closest?.("dialog")) return;
    event.preventDefault();
    if (form.hasAttribute("data-schema")) return void actions.save();
    const fields = form.elements;
    if (form.hasAttribute("data-search")) return void changeView({ search: fields.search.value.trim() || undefined });
    const column = current.page.table.columns.find(item => item.id === fields.columnId.value);
    const added = { columnId: column.id, operator: fields.operator.value };
    if (added.operator !== "empty") added.value = cellValue(column.type, fields.value.value);
    void changeView({ filters: [...(current.query.filters ?? []), added] });
  });
  function idle() {
    if (root.querySelector("dialog[open]") || display.querySelector("details[open]")) return false;
    const active = root.ownerDocument.activeElement;
    return !display.contains(active) || !active.matches("input, textarea, select");
  }
  return { render, idle };
}
