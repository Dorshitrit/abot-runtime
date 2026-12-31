import { escapeHtml } from "../../lib/text-format.js";
import { preferenceFields, summarySharing } from "../agent-note-preferences.js";
import { workspaceIcon } from "../workspace-icon.js";
import { executionAgentTablesAccessScope, tablesAccessScope } from "../tables/access.js";
import { renderWizardShell } from "./wizard-shell.js";

function action(name, text, disabled = false) {
  return `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="tables-${name}" ${disabled ? "disabled" : ""}>${text}</button>`;
}

function noteField(key, label, placeholder, pending) {
  const useAnswers = pending ? "" : `<span data-restore-answer="${key}" hidden>${action("use-" + key, "Use questionnaire answers")}</span>`;
  return `<div><label class="runtime-setup-field">
    <span class="setup-tables-row">${label}<small id="setup-count-${key}"></small></span>
    <textarea dir="auto" rows="3" data-runtime-setup-field="tables-${key}" autocomplete="off"
      placeholder="${placeholder}" aria-describedby="setup-count-${key}" ${pending ? "readonly" : ""}></textarea>
  </label>${useAnswers}</div>`;
}

function question(key, label, hint, rows = 1) {
  const attr = `data-runtime-setup-field="${key}" dir="auto" autocomplete="off" placeholder="${hint}"`;
  const field = rows === 1 ? `<input type="text" ${attr}>` : `<textarea rows="${rows}" ${attr}></textarea>`;
  return `<label class="runtime-setup-field">${label}${field}</label>`;
}

function draftHelp(draft) {
  if (draft.edited.size) return "Your manual edits take priority. Preview Agent Notes to review your answers.";
  if (draft.original.notes || draft.original.details) return "Your answers will be added to your existing notes. Preview them before saving.";
  return "";
}

function answersMarkup(state, pending) {
  if (!state.enabled || !state.draft) return "";
  const draft = state.draft;
  if (draft.preview) return noteField("notes", "Summary", "The essentials you want ABot to know", pending)
    + noteField("details", "Details", "More context for future conversations", pending);
  const help = draftHelp(draft);
  return `<section class="setup-tables-group">
    <div class="setup-about"><strong>About you</strong><small>Optional</small></div>
    <div class="setup-questions">
      ${question("work", "What do you do?", "Your work or day-to-day activities")}
      ${question("interests", "What interests you?", "Topics you enjoy")}
      ${question("goals", "What are you working toward?", "A project or personal goal", 2)}
      ${question("extra", "Anything else to remember?", "Your routines or preferences", 2)}
    </div>
    ${help ? `<p class="runtime-setup-feedback">${help}</p>` : ""}
  </section>`;
}

function shareExplanation(model, editor) {
  const policy = model?.effectiveExecutionPolicy ?? model?.executionPolicy;
  const supervisor = policy === "supervisor-worker-v1" && model.tablesAccess === "enabled";
  if (supervisor && (editor.supervisors.length || editor.optionsUnavailable)) return summarySharing(editor);
  if (policy === "execution-agent-v1" && model.tablesAccess !== "disabled")
    return `<p class="runtime-setup-feedback">${executionAgentTablesAccessScope}</p>`;
  return '<p class="runtime-setup-feedback">This model has no access to your notes. You can review access later in Models and Tables.</p>';
}

function privacy(state, editor, pending) {
  if (!state.loaded || !editor || !state.draft) return "";
  const { enabled, draft } = state;
  const who = enabled
    ? `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="tables-privacy"
        aria-expanded="${draft.expanded}">Who can see this? ${workspaceIcon(draft.expanded ? "up" : "down")}</button>`
    : "<strong>Tables access is off</strong>";
  const off = "Enable Tables to let ABot use your answers in future chats. With access off, only your preferences are saved locally. Existing notes won’t change.";
  return `<section class="setup-tables-group">
    <div class="setup-tables-row">
      ${who}
      <label class="setup-access"><span>${enabled ? "Tables access" : "Enable Tables"}</span>
        <span class="plugin-capability-switch">
          <input type="checkbox" role="switch" data-runtime-setup-field="tables-access" aria-describedby="setupAccessScope"
            ${enabled ? "checked" : ""} ${pending || state.accessNotice ? "disabled" : ""}>
          <span aria-hidden="true"></span>
        </span>
      </label>
    </div>
    ${enabled ? "" : `<p class="runtime-setup-feedback">${off}</p>`}
    <p class="runtime-setup-feedback" id="setupAccessScope" ${enabled && !draft.expanded ? "hidden" : ""}>${tablesAccessScope} Leave out passwords and API keys.</p>
    ${enabled && draft.expanded ? shareExplanation(state.model, editor) : ""}
  </section>`;
}

function feedback(state, snapshot) {
  if (state.operation === "saving") return '<p role="status" class="runtime-setup-feedback">Saving…</p>';
  if (state.busy) return '<p role="status" class="runtime-setup-feedback">Loading preferences…</p>';
  const error = snapshot?.error;
  const accessError = state.accessNotice;
  const reload = error && !snapshot.pending ? action("reload", snapshot.dirty ? "Discard draft and reload" : "Reload notes") : "";
  const saved = state.notesSaved ? "Agent Notes saved." : "";
  return `${saved ? `<p role="status" class="runtime-setup-feedback">${saved}</p>` : ""}
    ${state.accessSaved ? '<p role="status" class="runtime-setup-feedback">Agent access updated.</p>' : ""}
    ${error ? `<p class="runtime-setup-feedback error" role="alert">${escapeHtml(error)}</p>${reload}` : ""}
    ${accessError ? `<p class="runtime-setup-feedback error" role="alert">${escapeHtml(accessError)}</p>${action("refresh", "Reload access")}` : ""}`;
}

function previewAction(state, pending) {
  if (!state.draft || !state.loaded) return "<span></span>";
  if (!state.enabled) return '<small class="runtime-setup-feedback">Preferences only</small>';
  if (state.draft.preview) return action("answers", workspaceIcon("back") + " Back to answers", state.busy || pending);
  return action("preview", workspaceIcon("report") + " Preview Agent Notes", state.busy || pending);
}

export function renderPersonalization(state, snapshot, editor, canSave, label) {
  const preview = state.enabled && state.draft?.preview;
  const pending = Boolean(snapshot?.pending);
  const fields = state.loaded && editor && state.draft
    ? `<div class="setup-tables" ${pending ? "inert" : ""}>
      ${preferenceFields(editor)}
      ${answersMarkup(state, pending)}
      <p class="runtime-setup-feedback error" role="alert" data-personalization-limit hidden>Shorten the text in Preview Agent Notes before saving.</p>
      ${privacy(state, editor, pending)}
    </div>` : "";
  return renderWizardShell({
    steps: ["ABot Socket", "Personalization"], step: 1,
    title: preview ? "Preview Agent Notes" : "Make ABot yours",
    description: preview ? "Only you can change your preferences. You can edit these notes again in Tables."
      : "Choose how ABot replies and what it remembers across chats.",
    busy: state.busy,
    panelClass: "model-setup-wizard setup-personalization",
    content: fields + feedback(state, snapshot),
    footer: `${previewAction(state, pending)}<div class="runtime-setup-footer-actions">
      ${action("skip", "Skip for now", state.operation === "saving")}
      <button type="submit" class="runtime-setup-action" ${canSave ? "" : "disabled"}>${escapeHtml(label)}</button>
    </div>`,
  });
}
