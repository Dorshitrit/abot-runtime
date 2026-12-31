import {
  buildRowChange, buildStructureChange, createStructureDraft, droppedColumnCount, emptyTableEdits,
  patchTableCell, rejectedDraftCell, tableEditsPending, tableRequestId,
} from "../lib/tables-drafts.js";
import {
  noteChange, notesEditor, noteTextDraft, preferenceDraft, preferencesOnlyDraft, readNotesPage, sharingDraft,
} from "../lib/agent-notes-draft.js";

function initialWorkspace(query) {
  return {
    query, page: null, hidden: new Set(), structure: null, edits: emptyTableEdits(),
    notesDraft: null, error: "", notice: "", loading: false, saving: false, pending: null,
  };
}

function mutationDestination(change, receipt, query) {
  if (change.kind === "notes") return { kind: "notes" };
  if (change.kind === "deleteTable") return { kind: "catalog" };
  if (change.kind === "restore" || change.kind === "purge") return { kind: "trash" };
  if (change.kind !== "rows") return { kind: "rows", tableId: receipt.tableId };
  if (query.rowId && change.actions.some(action => action.kind === "delete")) {
    return { kind: "rows", tableId: change.tableId };
  }
  return query;
}

function confirmedChange(change, receipt) {
  if (change.kind === "purge") return "Permanently deleted.";
  if (change.kind === "restore") return "Restored.";
  if (change.kind === "deleteTable") return "Table moved to Trash.";
  if (change.kind === "create") return "Table created.";
  if (change.kind === "schema") return "Table settings saved.";
  if (!receipt.changed) return "Already up to date.";
  if (change.kind === "notes") return "Agent Notes saved.";
  return `${receipt.changed} ${receipt.changed === 1 ? "row" : "rows"} saved.`;
}

// Owns one environment-bound workspace. UI edits never modify the last confirmed result.
export function createTablesController({
  client, getEnvironmentId, render, confirm, newId = tableRequestId, initialQuery = { kind: "catalog" },
  loadPersonalization = false,
}) {
  let state = initialWorkspace(initialQuery);
  let active = false;
  let generation = 0;
  let sequence = 0;
  let editVersion = 0;
  let leaveAttempt = 0;
  let checking = false;
  let formBaseline = "";
  const capture = () => ({ environment: getEnvironmentId(), generation });
  function ownsResult(scope) {
    return scope.generation === generation && scope.environment === getEnvironmentId();
  }
  function busy() { return state.loading || state.saving; }
  function isDirty() {
    if (state.pending || state.saving || state.notesDraft || tableEditsPending(state.edits)) return true;
    if (!state.structure) return false;
    return JSON.stringify(state.structure) !== formBaseline;
  }
  function snapshot() { return { ...state, dirty: isDirty(), notesEditor: notesEditor(state) }; }
  function publish(partial = false) { render(snapshot(), partial); }
  function resetDraft() {
    editVersion++;
    state.structure = null;
    state.notesDraft = null;
    state.edits = emptyTableEdits();
    state.pending = null;
    state.error = "";
    state.invalidCell = undefined;
    formBaseline = "";
  }
  async function prepareLeave() {
    const attempt = ++leaveAttempt;
    if (state.saving) return false;
    if (!isDirty()) return true;
    const scope = capture();
    const revision = editVersion;
    const message = state.pending
      ? "This save has not been confirmed. Leaving will discard the local retry. Check the saved data before repeating this change."
      : "Discard your unsaved changes?";
    if (!await confirm(message, { title: "Leave without saving?", confirmLabel: "Discard", tone: "danger" })) return false;
    function canCommit() {
      if (!ownsResult(scope) || busy()) return false;
      return attempt === leaveAttempt && revision === editVersion;
    }
    function commit() {
      if (!canCommit()) return false;
      resetDraft();
      publish();
      return true;
    }
    commit.canCommit = canCommit;
    return canCommit() && commit;
  }

  async function navigate(query) {
    const scope = capture();
    const decision = await prepareLeave();
    if (!decision || !ownsResult(scope) || busy()) return;
    if (typeof decision === "function" && !decision()) return;
    resetDraft();
    state.notice = "";
    await read(query);
  }

  function canPoll() {
    if (!active || !state.page || state.structure || checking) return false;
    return !busy() && !isDirty();
  }
  async function read(query, background = false) {
    if (!active || !client.supportsTables()) return;
    const scope = capture();
    const current = ++sequence;
    const revision = editVersion;
    function currentRead() {
      if (!active || !ownsResult(scope) || sequence !== current) return false;
      return !background || editVersion === revision;
    }
    if (background) checking = true;
    else {
      state.loading = true;
      state.error = "";
      publish();
    }
    try {
      const needsPersonalization = loadPersonalization && query.kind === "notes";
      const page = needsPersonalization
        ? await readNotesPage(client, query, scope.environment)
        : await client.queryTables(query, scope.environment);
      if (!currentRead()) return;
      if (query.kind === "notes" && ![page.limits?.notes, page.limits?.details].every(n => Number.isSafeInteger(n) && n > 0)) {
        throw new Error("Agent Notes limits are unavailable. Reload and try again.");
      }
      if (background && JSON.stringify(page) === JSON.stringify(state.page)) return;
      if (query.tableId !== state.query.tableId) state.hidden.clear();
      if (page.table && page.table.columns.every(column => state.hidden.has(column.id))) state.hidden.clear();
      state.page = page;
      state.query = query;
      state.error = "";
      if (background) state.notice = "Updated to the latest saved data.";
    } catch (error) {
      if (!currentRead()) return;
      state.error = error.message;
      if (error.status === 404) {
        state.page = null;
        state.query = { kind: "catalog" };
      }
    } finally {
      if (sequence === current) checking = false;
      if (currentRead()) {
        state.loading = false;
        publish();
      }
    }
  }

  function refreshIfIdle() {
    if (canPoll()) return read(state.query, true);
  }
  function environmentChanged() {
    if (state.environment === getEnvironmentId()) return;
    generation++;
    checking = false;
    state = initialWorkspace(initialQuery);
    state.environment = getEnvironmentId();
    publish();
    if (active) return read(state.query);
  }
  function setActive(next) {
    if (active === next) return;
    active = next;
    if (active) {
      if (state.environment !== getEnvironmentId()) return environmentChanged();
      return read(state.query);
    }
    generation++;
    checking = false;
    // A clean settings form is still tied to the old table revision.
    if (!isDirty()) resetDraft();
    state.loading = false;
    state.saving = false;
  }

  function draftChanged(incremental = false) {
    editVersion++;
    state.notice = "";
    state.error = "";
    state.invalidCell = undefined;
    publish(incremental);
  }
  function editStructure() {
    if (busy() || isDirty()) return;
    state.structure = createStructureDraft(state.page?.table);
    formBaseline = JSON.stringify(state.structure);
    draftChanged();
  }
  function structureField(index, field, value) {
    if (!state.structure || busy() || state.pending) return;
    const target = index === undefined ? state.structure : state.structure.columns[index];
    if (!target || !Object.hasOwn(target, field)) return;
    target[field] = value;
    draftChanged(field !== "type");
  }
  function arrangeColumn(index, operation) {
    if (!state.structure || busy() || state.pending) return;
    const columns = state.structure.columns;
    if (operation === "add") {
      columns.push({ key: `new-${state.structure.nextKey++}`, name: "", type: "text", options: "" });
      return draftChanged();
    }
    if (operation === "remove") {
      if (columns.length < 2) return;
      columns.splice(index, 1);
      return draftChanged();
    }
    const destination = operation === "up" ? index - 1 : index + 1;
    if (!columns[destination] || !columns[index]) return;
    [columns[index], columns[destination]] = [columns[destination], columns[index]];
    draftChanged();
  }
  function addRow() {
    if (busy() || state.pending) return;
    state.edits.added.push({ id: newId(), values: {} });
    draftChanged();
  }
  function beginExpandedEdit() {
    // Discard pending background reads without marking the cell dirty before Apply.
    editVersion++;
  }
  function editCell(rowId, columnId, value) {
    if (busy() || state.pending) return;
    patchTableCell(state.edits, state.page?.rows ?? [], rowId, columnId, value);
    draftChanged(true);
  }
  function updateNotes(change, ...args) {
    if (busy() || state.pending || state.query.kind !== "notes" || !state.page) return;
    state.notesDraft = change(state, ...args);
    draftChanged(true);
  }
  function toggleRemoval(id) {
    if (busy() || state.pending) return;
    const edits = state.edits;
    const index = edits.added.findIndex(row => row.id === id);
    if (index !== -1) edits.added.splice(index, 1);
    else if (edits.removed.has(id)) edits.removed.delete(id);
    else edits.removed.add(id);
    draftChanged();
  }
  function toggleColumn(id) {
    if (state.hidden.has(id)) state.hidden.delete(id);
    else state.hidden.add(id);
    publish();
  }

  // Keep the exact body and request ID across ambiguous network failures.
  async function commit(change) {
    if (busy() || !active) return;
    const scope = capture();
    sequence++;
    checking = false;
    state.saving = true;
    state.notice = "";
    state.error = "";
    state.invalidCell = undefined;
    publish();
    let receipt;
    try {
      receipt = await client.changeTables(change, scope.environment);
      if (typeof receipt?.changed !== "number") throw new Error("Unexpected save response.");
    } catch (error) {
      if (!ownsResult(scope)) return;
      const uncertain = !error.status || error.status >= 500;
      state.pending = uncertain ? change : null;
      state.error = uncertain ? "Save unconfirmed. Retry this exact change to check its status." : error.message;
      state.invalidCell = rejectedDraftCell(change, error.payload?.cell ?? error.cell, state);
      if (state.invalidCell) state.hidden.delete(state.invalidCell.columnId);
    } finally {
      if (ownsResult(scope)) state.saving = false;
    }
    if (!ownsResult(scope)) return;
    if (!receipt || typeof receipt.changed !== "number") return publish();
    const query = mutationDestination(change, receipt, state.query);
    state.notice = confirmedChange(change, receipt);
    resetDraft();
    state.page = null;
    state.query = query;
    await read(query);
  }
  async function submit(change, warning, label = "Move to Trash") {
    if (busy() || state.pending || !active) return;
    const scope = capture();
    const version = editVersion;
    const page = state.page;
    if (warning && !await confirm(warning, { title: `${label}?`, confirmLabel: label, tone: "danger" })) return;
    if (!ownsResult(scope) || editVersion !== version || page !== state.page) return;
    await commit({ ...change, requestId: newId() });
  }
  function savePreferences(privateAtRevision) {
    if (state.pending) return commit(state.pending);
    if (busy() || !active || state.query.kind !== "notes" || !state.notesDraft) return;
    // Keep the entire draft available if the owner retries with access enabled.
    const draft = preferencesOnlyDraft(state);
    if (draft) return submit(noteChange({ ...draft, privateAtRevision }));
    resetDraft();
    publish();
  }
  function save() {
    if (state.pending) return commit(state.pending);
    if (state.query.kind === "notes") {
      if (!state.notesDraft || notesEditor(state)?.tooLong) return;
      return submit(noteChange(state.notesDraft));
    }
    const { page, structure, edits } = state;
    if (structure) {
      const count = droppedColumnCount(page?.table, structure);
      const warning = count ? `Move ${count} ${count === 1 ? "column and its" : "columns and their"} data to Trash?` : "";
      return submit(buildStructureChange(page?.table, structure, edits.added), warning);
    }
    if (!page?.table || !isDirty()) return;
    const count = edits.removed.size;
    const warning = count ? `Move ${count} ${count === 1 ? "row" : "rows"} to Trash and save these edits?` : "";
    return submit(buildRowChange(page, edits), warning);
  }
  function deleteTable() {
    if (isDirty()) return;
    const table = state.page.table;
    return submit({ kind: "deleteTable", tableId: table.id, expectedRevision: table.revision },
      `Move “${table.name}” and all its rows to Trash?`);
  }
  function trashAction(index, kind) {
    const item = state.page.items[index];
    if (!item) return;
    const { tableId, id, deletedAt } = item;
    const warning = kind === "purge" ? `Permanently delete “${item.label}”? This cannot be undone.` : "";
    return submit({ kind, tableId, target: item.kind, id, deletedAt }, warning, "Delete forever");
  }
  return {
    setActive, environmentChanged, prepareLeave, isDirty, refreshIfIdle, snapshot, navigate, save,
    editStructure, structureField, arrangeColumn, addRow, toggleRemoval, beginExpandedEdit, editCell, toggleColumn, deleteTable, trashAction,
    editNotes: (field, value) => updateNotes(noteTextDraft, field, value),
    editPreference: (field, value) => updateNotes(preferenceDraft, field, value),
    shareSummary: (id, share) => updateNotes(sharingDraft, id, share),
    savePreferences,
  };
}
