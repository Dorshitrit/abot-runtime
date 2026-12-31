import { handlePreferenceInput, updatePreferences } from "../agent-note-preferences.js";

const answerFields = ["work", "interests", "goals", "extra"];
const notesField = name => name === "tables-notes" || name === "tables-details";

function joinAnswers(first, prefix, second) {
  const object = second.trim();
  return [first.trim(), object && prefix + object].filter(Boolean).join("\n");
}

function generatedText(answers, key) {
  if (key === "notes") return joinAnswers(answers.work, "Interests · ", answers.interests);
  const goal = answers.goals.trim();
  return joinAnswers(goal && "Goals · " + goal, "", answers.extra);
}

function proposedText(draft, key) {
  const existing = draft.original[key];
  const proposed = generatedText(draft.answers, key);
  if (!proposed) return existing;
  return [existing, proposed].filter(Boolean).join("\n");
}

function usesSupervisorConsent(model) {
  const policy = model?.effectiveExecutionPolicy ?? model?.executionPolicy;
  return policy === "supervisor-worker-v1" && model.tablesAccess === "enabled" && Boolean(model.profileId);
}

export function draftPersonalization(controller, model) {
  const { page, notesEditor } = controller.snapshot();
  if (!notesEditor) return;
  const original = { notes: notesEditor.notes.value, details: notesEditor.details.value };
  const fresh = page.revision === 0 && !original.notes && !original.details;
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const suggestDeviceZone = fresh && device && !notesEditor.preferences.timeZone;
  if (suggestDeviceZone) controller.editPreference("timeZone", device);
  return {
    original, answers: { work: "", interests: "", goals: "", extra: "" },
    edited: new Set(), preview: false, expanded: usesSupervisorConsent(model),
  };
}

export function onboardingEditor(controller, state) {
  const { notesEditor } = controller.snapshot();
  if (!notesEditor) return;
  const model = state.model;
  const supervisors = usesSupervisorConsent(model)
    ? notesEditor.supervisors.filter(profile => profile.id === model.profileId)
    : [];
  return { ...notesEditor, supervisors };
}

function refreshGeneratedNotes(controller, draft) {
  for (const key of ["notes", "details"]) {
    if (!draft.edited.has(key)) controller.editNotes(key, proposedText(draft, key));
  }
}

export function updatePersonalization(field, state, controller) {
  const { draft, enabled } = state;
  if (!draft || controller.snapshot().pending) return;
  if (field.dataset.noteShare !== undefined && !mayShare(state, controller, field.dataset.noteShare)) return;
  if (handlePreferenceInput(field, controller) || !enabled) return;
  const name = field.dataset.runtimeSetupField;
  if (draft.preview && notesField(name)) {
    const key = name.slice("tables-".length);
    draft.edited.add(key);
    controller.editNotes(key, field.value);
    return;
  }
  if (draft.preview || !answerFields.includes(name)) return;
  draft.answers[name] = field.value;
  refreshGeneratedNotes(controller, draft);
}

function mayShare(state, controller, id) {
  if (!state.enabled || !usesSupervisorConsent(state.model)) return false;
  return onboardingEditor(controller, state).supervisors.some(profile => profile.id === id);
}

export function changePersonalizationView(action, draft, controller) {
  if (!draft || controller.snapshot().pending) return;
  if (action === "tables-preview") draft.preview = true;
  if (action === "tables-answers") draft.preview = false;
  if (action === "tables-privacy") draft.expanded = !draft.expanded;
  if (action !== "tables-use-notes" && action !== "tables-use-details") return;
  const key = action.slice("tables-use-".length);
  draft.edited.delete(key);
  refreshGeneratedNotes(controller, draft);
}

export function syncPersonalization(container, state, controller) {
  const editor = onboardingEditor(controller, state);
  if (!editor || !state.draft) return;
  updatePreferences(container, editor);
  for (const key of answerFields) {
    const input = container.querySelector(`[data-runtime-setup-field="${key}"]`);
    if (input && input.value !== state.draft.answers[key]) input.value = state.draft.answers[key];
  }
  for (const key of ["notes", "details"]) {
    const field = container.querySelector(`[data-runtime-setup-field="tables-${key}"]`);
    const counter = container.querySelector(`[id="setup-count-${key}"]`);
    if (!field || !counter) continue;
    const restore = container.querySelector(`[data-restore-answer="${key}"]`);
    if (restore) restore.hidden = !state.draft.edited.has(key);
    const { value, tooLong, count, limit } = editor[key];
    if (field.value !== value) field.value = value;
    field.setAttribute("aria-invalid", String(tooLong));
    counter.textContent = `${count} / ${limit}` + (tooLong ? " · Shorten to save" : "");
  }
  const error = container.querySelector("[data-personalization-limit]");
  if (error) error.hidden = !state.enabled || !editor.tooLong;
}
