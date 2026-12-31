import { confirmDialog } from "../confirmation-dialog.js";
import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import {
  readMemoryEditorInput,
  renderMemoryRecordEditor,
} from "./record-editor.js";
import { mountMemoryDialog } from "./memory-dialog.js";
import { memoryActionButton } from "./action-button.js";
import { renderMemoryIcon } from "./icons.js";
import { renderMemoryRecordList } from "./record-list.js";
import {
  buildMemoryDeleteConfirmation,
  createMemoryManagerView,
} from "./view-model.js";

export function createLongTermMemoryManager({
  actions,
  onStatusChange = () => {},
  getEnvironmentId = () => "",
  confirmDelete = (message) => confirmDialog(message, { title: "Delete memory", confirmLabel: "Delete memory", tone: "danger" }),
}) {
  let root = null;
  let view = null;

  function mount(nextRoot) {
    if (root === nextRoot) return;
    unbind();
    root = nextRoot;
    root?.addEventListener("click", handleClick);
    root?.addEventListener("submit", handleSubmit);
    render(actions.snapshot());
  }

  function unbind() {
    root?.removeEventListener("click", handleClick);
    root?.removeEventListener("submit", handleSubmit);
  }

  function render(snapshot) {
    view = createMemoryManagerView(snapshot);
    if (!root) return;
    root.innerHTML = managerMarkup(view);
    onStatusChange(view.status);
    mountMemoryDialog(root, actions.cancelEdit);
  }

  function handleClick(event) {
    const button = event.target.closest("[data-memory-management-action]");
    if (!button) return;
    const action = button.dataset.memoryManagementAction;
    const recordId = button.dataset.memoryId || "";
    if (action === "toggle-content") {
      toggleMemoryContent(button);
      return;
    }
    if (action === "refresh") void actions.refresh();
    if (action === "create") actions.beginCreate();
    if (action === "edit") actions.beginEdit(recordId);
    if (action === "clear-search") void actions.search("");
    if (action === "toggle-origin")
      void actions.setOriginFilter(view.originFilter ? "" : "passive_observation");
    if (action === "previous-page") void actions.changePage(-1);
    if (action === "next-page") void actions.changePage(1);
    if (action === "delete") void confirmAndDelete(recordId);
  }

  function handleSubmit(event) {
    event.preventDefault();
    if (event.target.matches("[data-memory-search-form]")) {
      const input = root.querySelector("[data-memory-search-input]");
      void actions.search(input?.value || "");
      return;
    }
    if (!event.target.matches("[data-memory-editor]")) return;
    const input = readMemoryEditorInput(root);
    if (input) void actions.save(input);
  }

  async function confirmAndDelete(recordId) {
    const record = view?.items.find((item) => item.id === recordId);
    if (!record) return;
    const environmentId = getEnvironmentId();
    const targetRoot = root;
    const updatedAt = record.updatedAt;
    if (!await confirmDelete(buildMemoryDeleteConfirmation(record))) return;
    if (environmentId !== getEnvironmentId() || root !== targetRoot) return;
    const snapshot = actions.snapshot();
    if (snapshot.mutation || snapshot.loading) return;
    const current = snapshot.items.find((item) => item.id === recordId);
    if (current !== record || current.updatedAt !== updatedAt) return;
    await actions.deleteMemory(record.id);
  }

  function toggleMemoryContent(button) {
    const record = button.closest("[data-memory-record-id]");
    if (!record) return;
    const expanded = record.classList.toggle("expanded");
    const label = expanded ? "Collapse memory" : "Expand memory";
    button.setAttribute("aria-expanded", String(expanded));
    button.setAttribute("title", label);
  }

  return Object.freeze({
    mount,
    render,
    focusRecord(id) {
      const record = [...root.querySelectorAll("[data-memory-record-id]")]
        .find(node => node.dataset.memoryRecordId === id);
      if (!record) return false;
      const toggle = record.querySelector('[data-memory-management-action="toggle-content"]');
      if (toggle && !record.classList.contains("expanded")) toggleMemoryContent(toggle);
      record.tabIndex = -1;
      record.focus({ preventScroll: true });
      record.scrollIntoView({ block: "center" });
      return true;
    },
    focus: () => root?.querySelector(".memory-management-toolbar")?.scrollIntoView({ block: "start" }),
  });
}

function managerMarkup(view) {
  const feedback = feedbackMarkup(view);
  return `
    <section class="memory-management-card" aria-label="Stored memories" aria-busy="${view.busy}">
      ${availabilityMarkup(view)}
      <div class="memory-management-toolbar">
        ${searchMarkup(view)}
        <button class="memory-origin-filter" type="button" data-memory-management-action="toggle-origin"
          aria-pressed="${!view.query && view.originFilter === "passive_observation"}"
          ${view.query ? 'disabled title="Activity filter is paused during semantic search"' : ""}>
          ${renderMemoryIcon("computer")}Computer activity${view.query && view.originFilter ? " (paused)" : ""}
        </button>
        <button class="primary-button memory-add-button" type="button" data-memory-management-action="create"
          ${!view.canWrite || view.mutation ? "disabled" : ""}>${renderMemoryIcon("add")}Add memory</button>
      </div>
      ${view.editor ? renderMemoryRecordEditor(view, feedback) : feedback}
      ${renderMemoryRecordList(view)}
      ${paginationMarkup(view)}
    </section>
  `;
}

function searchMarkup(view) {
  const disabled = !view.canWrite || view.busy;
  const clear = view.query
    ? memoryActionButton("clear-search", "close", "Clear search", { disabled: view.busy })
    : "";
  return `<form class="memory-search" role="search" data-memory-search-form>
    <label class="sr-only" for="memoryManagementSearch">Search stored memories</label>
    ${renderMemoryIcon("search")}
    <input id="memoryManagementSearch" data-memory-search-input type="search"
      value="${escapeAttribute(view.query)}" placeholder="Search memories by meaning"
      autocomplete="off" ${disabled ? "disabled" : ""} />
    ${clear}
    <button class="memory-icon-button" type="submit" aria-label="Search" title="Search"
      ${disabled ? "disabled" : ""}>${renderMemoryIcon("submit")}</button>
  </form>`;
}

function availabilityMarkup(view) {
  if (view.enabled === false) {
    return '<p class="memory-management-notice">Memory is disabled. You can still review and delete stored memories.</p>';
  }
  if (view.available === false) {
    return '<p class="memory-management-notice error-text">Memory storage or its embedding provider is unavailable. Existing records remain visible when storage can be read.</p>';
  }
  return "";
}

function feedbackMarkup(view) {
  if (view.error) {
    return `<p class="memory-management-feedback error-text" role="alert">${escapeHtml(view.error)}</p>`;
  }
  return view.message
    ? `<p class="memory-management-feedback" role="status">${escapeHtml(view.message)}</p>`
    : '<div class="sr-only" role="status" aria-live="polite"></div>';
}

function paginationMarkup(view) {
  const previous = memoryActionButton("previous-page", "previous", "Previous page", {
    disabled: !view.hasPreviousPage || view.busy,
  });
  const next = memoryActionButton("next-page", "next", "Next page", {
    disabled: !view.hasNextPage || view.busy,
  });
  return `<div class="memory-pagination" aria-label="Memory pages">
    <span>${escapeHtml(view.pageLabel)}</span>
    ${view.hasPreviousPage || view.hasNextPage ? previous + next : ""}
    ${memoryActionButton("refresh", "refresh", "Refresh memories", { disabled: view.busy })}
  </div>`;
}
