import { createTablesController } from "../../controllers/tables-controller.js";
import { createTablesAccessController } from "../../controllers/tables-access-controller.js";
import { escapeHtml } from "../../lib/text-format.js";
import { confirmDialog } from "../confirmation-dialog.js";
import { tablesAccessScope } from "../tables/access.js";
import {
  changePersonalizationView, draftPersonalization, onboardingEditor, syncPersonalization, updatePersonalization,
} from "./personalization.js";
import { renderPersonalization } from "./personalization-form.js";

// The early step is access-only. After Socket the same grant and revision checks
// protect the optional, environment-bound Agent Notes draft.
export function createSetupTablesStep({ container, client, getEnvironmentId, onChange, onComplete }) {
  let state;
  let notes;
  const access = createTablesAccessController({
    client, getEnvironmentId,
    render(snapshot) {
      if (snapshot.environment !== state.environment || snapshot.busy) return;
      state.access = snapshot.access;
      state.enabled = snapshot.access?.enabled;
      state.accessNotice = snapshot.notice;
      state.loaded = Boolean(snapshot.access);
    },
  });

  function reset() {
    notes?.setActive(false);
    notes = undefined;
    state = { busy: false, loaded: false, environment: getEnvironmentId() };
    access.refresh(false);
  }
  reset();

  const current = target => target === state && target.environment === getEnvironmentId();
  const accessChanged = () => state.loaded && state.enabled !== state.access.enabled;
  const personalizing = () => Boolean(state.finish);

  async function run(operation, work) {
    const target = state;
    if (!current(target) || target.busy || target.completed) return;
    target.busy = true;
    target.operation = operation;
    onChange();
    try {
      await work(target);
    } finally {
      target.busy = false;
      target.operation = "";
      if (current(target) && !target.completed) onChange();
    }
  }

  function load() {
    if (!current(state) || state.completed) reset();
    if (state.loaded) return;
    return run("access", () => access.refresh(true));
  }

  function personalize(model, finish) {
    reset();
    state.model = model;
    state.finish = finish;
    notes = createTablesController({
      client, getEnvironmentId, initialQuery: { kind: "notes" }, confirm: confirmDialog,
      loadPersonalization: true, render() {},
    });
    return run("notes", async target => {
      await Promise.all([access.refresh(true), notes.setActive(true)]);
      if (current(target)) target.draft = draftPersonalization(notes, model);
    });
  }

  async function reloadNotes(target) {
    const original = notes.snapshot().page;
    await notes.navigate({ kind: "notes" });
    if (!current(target) || original === notes.snapshot().page) return;
    target.draft = draftPersonalization(notes, target.model);
  }

  async function finishPersonalization(target) {
    const finish = target.finish;
    reset();
    await finish();
  }

  function click(name) {
    if (!current(state) || !name) return;
    const canSkip = personalizing() && state.operation !== "saving";
    if (name === "tables-skip" && canSkip) return finishPersonalization(state);
    if (state.busy) return;
    if (name === "tables-refresh") return run("access", () => access.refresh(true));
    if (name === "tables-reload" && notes) return run("notes", reloadNotes);
    if (!personalizing() || !name.startsWith("tables-")) return;
    changePersonalizationView(name, state.draft, notes);
    const focus = name === "tables-preview" || name === "tables-answers";
    onChange({ focus });
  }

  function canContinue() {
    if (!current(state) || state.busy || !state.loaded || state.accessNotice) return false;
    if (!personalizing()) return true;
    if (!state.draft) return false;
    return !state.enabled || notes.snapshot().notesEditor?.tooLong === false;
  }

  function primaryLabel() {
    if (state.operation === "saving") return "Saving…";
    if (notes?.snapshot().pending) return "Retry save";
    if (personalizing()) return "Save & start";
    return accessChanged() ? "Save and continue" : "Continue";
  }

  function input(field) {
    if (!current(state) || state.busy || notes?.snapshot().pending) return;
    if (field.dataset.runtimeSetupField === "tables-access") return changeAccess(field.checked);
    if (!personalizing()) return;
    updatePersonalization(field, state, notes);
    if (notes.isDirty()) state.notesSaved = false;
    afterPaint();
  }

  function changeAccess(enabled) {
    if (state.accessNotice) return;
    state.enabled = enabled;
    if (!personalizing()) return afterPaint();
    if (state.draft) Object.assign(state.draft, { expanded: enabled, preview: false });
    onChange();
  }

  function afterPaint() {
    if (!current(state)) return;
    if (personalizing()) syncPersonalization(container, state, notes);
    const submit = container.querySelector('.runtime-setup-action[type="submit"]');
    if (!submit) return;
    submit.disabled = !canContinue();
    submit.textContent = primaryLabel();
  }

  async function saveAccess(target) {
    const requested = target.enabled;
    await access.change(requested);
    if (!current(target) || target.accessNotice || target.access?.enabled !== requested) return false;
    target.accessSaved = true;
    return true;
  }

  // The environment grant can also change from another window while a draft is open.
  async function confirmAccessOff(target) {
    if (accessChanged()) return saveAccess(target);
    if (!notes?.isDirty()) return true;
    const revision = target.access.revision;
    await access.refresh(true);
    if (!current(target) || !target.loaded) return false;
    if (!target.access.enabled && target.access.revision === revision) return true;
    target.accessNotice = "Access changed elsewhere. Review the current setting before saving your notes.";
    return false;
  }

  async function saveNotes(target) {
    if (!notes.isDirty()) return true;
    if (target.enabled) await notes.save();
    else await notes.savePreferences(target.access.revision);
    if (!current(target) || notes.isDirty()) return false;
    target.notesSaved = true;
    target.draft = draftPersonalization(notes, target.model);
    return true;
  }

  // Revoke before writing private preferences. Grant only after the notes save succeeds.
  async function persist(target) {
    if (!target.enabled && !await confirmAccessOff(target)) return;
    if (!current(target)) return;
    if (notes && !await saveNotes(target)) return;
    if (!current(target)) return;
    if (accessChanged() && !await saveAccess(target)) return;
    if (!current(target)) return;
    target.completed = true;
    target.busy = false;
    if (target.finish) return finishPersonalization(target);
    onComplete();
  }

  function submit() {
    if (canContinue()) return run("saving", persist);
  }

  function accessMarkup() {
    if (state.operation === "access") return '<p class="runtime-setup-feedback" role="status">Checking access…</p>';
    const warning = state.accessNotice ? `<p class="runtime-setup-feedback error" role="alert">${escapeHtml(state.accessNotice)}</p>
      <button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="tables-refresh">Reload access</button>` : "";
    if (!state.loaded) return warning;
    return `<div class="setup-tables"><div class="setup-tables-group">
      <div class="setup-tables-row">
        <strong id="setupTablesTitle">Agent access · <bdi>${escapeHtml(state.environment)}</bdi></strong>
        <label class="plugin-capability-switch">
          <input type="checkbox" role="switch" data-runtime-setup-field="tables-access" aria-labelledby="setupTablesTitle"
            aria-describedby="setupTablesHelp" ${state.enabled ? "checked" : ""} ${warning ? "disabled" : ""}>
          <span aria-hidden="true"></span>
        </label>
      </div>
      <p class="runtime-setup-feedback" id="setupTablesHelp">Off blocks all models in this environment. ${tablesAccessScope}</p>
      ${warning}
    </div>
    <p class="runtime-setup-feedback">Access changes take effect as soon as you save.</p></div>`;
  }

  function markup() {
    if (!current(state)) return "";
    if (!personalizing()) return accessMarkup();
    return renderPersonalization(state, notes.snapshot(), onboardingEditor(notes, state), canContinue(), primaryLabel());
  }

  function summary() {
    if (!current(state) || !state.completed) return "";
    return `<div><dt>Agent access to Tables</dt><dd>${state.access.enabled ? "On" : "Off"}</dd></div>`;
  }

  return { get state() { return state; }, load, personalize, personalizing, reset, markup, input, click, submit, primaryLabel, canContinue, summary, afterPaint };
}
