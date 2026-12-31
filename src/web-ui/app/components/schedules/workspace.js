import { confirmDialog } from "../confirmation-dialog.js";
import { updateLiveRegion } from "../../lib/live-region.js";
import { escapeHtml } from "../../lib/text-format.js";
import { scheduleListJobs } from "../../lib/schedule-presentation.js";
import { scheduleRows, commonTimeZone } from "./rows.js";
import { scheduleIcon } from "./icons.js";
import { createScheduleForm } from "./form.js";
import { renderScheduleDetails } from "./details.js";
import { scheduleErrorMessage } from "../../lib/schedule-errors.js";
import {
  scheduleWorkspaceState,
  renderScheduleWorkspaceState,
} from "./workspace-state.js";

export function createSchedulesWorkspace({
  root,
  actions,
  getCurrentSessionId,
  getEnvironmentId = () => "",
  getAgentModes,
  documentRoot = document,
  confirmDiscard = (message) => confirmDialog(message, { title: "Unsaved schedule", confirmLabel: "Discard changes", tone: "danger" }),
}) {
  let editorIdentity = null;
  let leaveRevision = 0;
  let expandedId = "";
  root.innerHTML = `<div class="schedules-content">
    <div class="schedules-toolbar">
      <label class="schedule-search">${scheduleIcon("search")}<input type="search" placeholder="Search schedules" aria-label="Search schedules"></label>
      <select aria-label="Filter schedule status"><option value="current">Active &amp; paused</option><option value="active">Active</option><option value="paused">Paused</option><option value="completed">Completed</option><option value="cancelled">Cancelled</option><option value="all">All statuses</option></select>
      <button type="button" class="primary-button" data-create>${scheduleIcon("plus")}New schedule</button>
    </div>
    <section class="schedule-workspace-state" aria-live="polite" hidden></section>
    <div class="schedules-layout">
      <div class="schedules-list" aria-label="Schedules"></div>
      <section class="schedule-details" aria-label="Schedule details" hidden></section>
    </div>
    <div class="schedules-feedback" role="status" aria-live="polite"></div>
  </div>`;
  const refreshButton = root.parentElement?.querySelector("[data-refresh-schedules]");
  const list = root.querySelector(".schedules-list");
  const details = root.querySelector(".schedule-details");
  const search = root.querySelector('[type="search"]');
  const filter = root.querySelector("select");
  const feedback = root.querySelector(".schedules-feedback");
  const createButton = root.querySelector("[data-create]");
  const toolbar = root.querySelector(".schedules-toolbar");
  const layout = root.querySelector(".schedules-layout");
  const workspaceState = root.querySelector(".schedule-workspace-state");
  search.addEventListener("input", applyFilter);
  filter.addEventListener("change", applyFilter);
  refreshButton?.addEventListener("click", async () => {
    if (await prepareLeave()) void actions.load();
  });
  createButton.addEventListener("click", async () => {
    if (await prepareLeave()) actions.beginEdit();
  });

  async function prepareLeave() {
    const prepared = await prepareEnvironmentChange();
    if (!prepared || prepared.canCommit() === false) return false;
    prepared();
    return true;
  }

  async function prepareEnvironmentChange() {
    const request = ++leaveRevision;
    const environmentId = getEnvironmentId();
    const editor = actions.snapshot().editor;
    const form = details.querySelector(".schedule-editor");
    const fingerprint = scheduleDraftFingerprint(form);
    const commit = () => {
      if (!commit.canCommit()) return false;
      if (editor) actions.cancelEdit();
      return true;
    };
    commit.canCommit = () => {
      if (request !== leaveRevision) return false;
      if (environmentId !== getEnvironmentId()) return false;
      if (actions.snapshot().mutation) return false;
      if (actions.snapshot().editor !== editor) return false;
      if (details.querySelector(".schedule-editor") !== form) return false;
      return scheduleDraftFingerprint(form) === fingerprint;
    };
    if (editor && !await canDiscardScheduleDraft()) return null;
    return commit.canCommit() ? commit : null;
  }

  function scheduleDraftFingerprint(form) {
    return form ? JSON.stringify([...new FormData(form)]) : "";
  }

  async function canDiscardScheduleDraft() {
    const form = details.querySelector(".schedule-editor");
    if (form?.dataset.dirty !== "true") return true;
    return await confirmDiscard("Discard this unsaved schedule?");
  }

  async function applyFilter() {
    const query = search.value;
    const status = filter.value;
    if (!await prepareLeave()) {
      if (search.value !== query || filter.value !== status) return;
      const snapshot = actions.snapshot();
      search.value = snapshot.query;
      filter.value = snapshot.filter;
      return;
    }
    void actions.filter(query, status);
  }

  function revealJob(jobId) {
    expandedId = jobId;
  }

  async function toggleRow(jobId) {
    if (!await prepareLeave()) return;
    const snapshot = actions.snapshot();
    if (jobId === snapshot.selectedId) {
      expandedId = expandedId === jobId ? "" : jobId;
      render(snapshot);
      return;
    }
    revealJob(jobId);
    void actions.select(jobId);
  }

  function showDetails(snapshot, visible) {
    const changed = updateLiveRegion(list, scheduleRows(visible, snapshot));
    const selected = snapshot.selectedId;
    if (!snapshot.loading && expandedId !== selected) expandedId = "";
    const missing = selected && !snapshot.jobs.some(job => job.id === selected);
    let target = null;
    for (const button of list.querySelectorAll("[data-job-id]")) {
      const id = button.dataset.jobId;
      if (changed) button.addEventListener("click", () => toggleRow(id));
      const open = id === selected && id === expandedId;
      button.setAttribute("aria-expanded", String(open));
      if (open) target = button.parentElement;
    }
    details.hidden = !target && !missing;
    if (details.hidden) return;
    const container = target || layout;
    if (details.parentElement !== container) container.append(details);
    renderScheduleDetails({ root: details, snapshot, actions });
  }

  function showEditor(snapshot) {
    details.hidden = false;
    if (details.parentElement !== layout) layout.append(details);
    details.classList.remove("schedule-details-placeholder");
    if (editorIdentity === snapshot.editor) return;
    editorIdentity = snapshot.editor;
    details.replaceChildren(
      createScheduleForm({
        documentRoot,
        job: snapshot.editor.job,
        initialValues: snapshot.editor.initialValues,
        sessions: snapshot.sessions,
        models: snapshot.models,
        modes: getAgentModes(),
        currentSessionId: getCurrentSessionId(),
        onSave: actions.save,
        onCancel: actions.cancelEdit,
      }),
    );
    const focus = snapshot.editor.focusPermissions ? "toolPermissionMode" : "title";
    details.querySelector(`[name="${focus}"]`).focus();
  }

  function render(snapshot) {
    search.value = snapshot.query;
    filter.value = snapshot.filter;
    const visible = scheduleListJobs(
      snapshot.jobs,
      snapshot.query,
      snapshot.filter,
      snapshot.sessions,
    );
    const pageState = scheduleWorkspaceState(snapshot);
    const editing = Boolean(snapshot.editor);
    toolbar.hidden = Boolean(pageState) || editing;
    if (refreshButton) refreshButton.hidden = Boolean(pageState);
    layout.hidden = Boolean(pageState);
    feedback.hidden = Boolean(pageState) || editing;
    list.hidden = editing;
    renderScheduleWorkspaceState({
      root: workspaceState,
      state: pageState,
      actions: {
        refresh: () => void actions.load(),
        create: () => actions.beginEdit(),
        chat: () => actions.openConversation(getCurrentSessionId()),
      },
    });
    const zone = commonTimeZone(visible);
    const count = `${visible.length} of ${snapshot.jobs.length} schedules`;
    const summary = `<span>${count}</span><span>${escapeHtml(zone)}</span>`;
    const status = snapshot.loading ? "Loading schedules…" : summary;
    const message = snapshot.error ? escapeHtml(scheduleErrorMessage(snapshot.error)) : status;
    updateLiveRegion(feedback, message);
    feedback.classList.toggle("schedule-error", Boolean(snapshot.error));
    root.setAttribute("aria-busy", String(snapshot.loading));
    createButton.disabled = snapshot.loading || snapshot.sessions.length === 0;
    createButton.title = snapshot.sessions.length
      ? "Create a schedule"
      : "Start a conversation before creating a schedule";
    if (pageState) return;
    if (snapshot.editor) return showEditor(snapshot);
    if (editorIdentity && snapshot.mutation === "save") revealJob(snapshot.selectedId);
    if (editorIdentity) details.replaceChildren();
    editorIdentity = null;
    showDetails(snapshot, visible);
  }
  return { render, prepareLeave, prepareEnvironmentChange, revealJob };
}
