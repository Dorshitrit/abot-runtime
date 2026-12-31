import { escapeAttribute, escapeHtml } from "../lib/text-format.js";
import { option } from "./tables/controls.js";
import { workspaceIcon } from "./workspace-icon.js";

const languages = [
  ["", "Match my message"], ["en", "English"], ["he", "Hebrew"], ["ar", "Arabic"],
  ["zh", "Chinese"], ["nl", "Dutch"], ["fr", "French"], ["de", "German"],
  ["hi", "Hindi"], ["it", "Italian"], ["ja", "Japanese"], ["ko", "Korean"],
  ["pl", "Polish"], ["pt", "Portuguese"], ["ru", "Russian"],
  ["es", "Spanish"], ["tr", "Turkish"], ["uk", "Ukrainian"],
];
const styles = [
  ["", "Adaptive"], ["concise", "Concise"], ["detailed", "Detailed"],
  ["step_by_step", "Step by step"], ["technical", "Technical"],
];

function zoneChoices({ serverTimeZone, preferences }) {
  const device = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const zones = new Set([device, "UTC", serverTimeZone, preferences.timeZone, ...(Intl.supportedValuesOf?.("timeZone") ?? [])]);
  const choices = [["", "Automatic"]];
  for (const zone of zones) {
    if (zone) choices.push([zone, zone === device ? zone + " · Device" : zone]);
  }
  return choices;
}

function timeLabel({ serverTimeZone, preferences }) {
  const zone = preferences.timeZone;
  const instant = new Date();
  const clock = timeZone => new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit" }).format(instant);
  try {
    const times = [];
    if (zone) times.push(clock(zone) + " local");
    if (serverTimeZone) times.push(clock(serverTimeZone) + " server (" + serverTimeZone + ")");
    return times.join(" · ");
  } catch {
    return "Time zone preview unavailable on this device.";
  }
}

function selectField(preferences, key, label, choices) {
  const value = preferences[key] ?? "";
  const options = choices.map(([id, name]) => option(id, name, value));
  // A preference from another client must remain visible, even on an older browser.
  if (!choices.some(([id]) => id === value)) options.push(option(value, value, value));
  return `<label><span>${label}</span>
    <select data-note-preference="${key}">${options.join("")}</select></label>`;
}

/** One editable preferences form for onboarding and the owner's Agent Notes. */
export function preferenceFields(editor) {
  const { preferences } = editor;
  const time = timeLabel(editor);
  return `<div class="agent-note-fields">
    <label><span>First name</span><input type="text" dir="auto" data-note-preference="firstName"
      maxlength="55" autocomplete="off" placeholder="What should ABot call you?" value="${escapeAttribute(preferences.firstName)}"></label>
    ${selectField(preferences, "preferredLanguage", "Agent reply language", languages)}
    <div>${selectField(preferences, "timeZone", "Time zone", zoneChoices(editor))}
      <small class="agent-note-clock" ${time ? "" : "hidden"}>${workspaceIcon("clock")}<span data-note-clock>${escapeHtml(time)}</span></small>
    </div>
    ${selectField(preferences, "responseStyle", "Response style", styles)}
  </div>`;
}

function shareRow({ id, label }, sharedWith) {
  const profile = label && label !== id ? `${label} · ${id}` : id;
  return `<label><bdi>${escapeHtml(profile)}</bdi>
    <input type="checkbox" role="switch" class="workspace-switch" data-note-share="${escapeAttribute(id)}"
      aria-label="Share preferences and summary with ${escapeAttribute(profile)}" ${sharedWith.includes(id) ? "checked" : ""}></label>`;
}

export function summarySharing({ supervisors, sharedWith, originalSharing, optionsUnavailable }, includeInactive = false) {
  const profiles = [...supervisors];
  // Only Tables manages all existing grants. Setup controls the selected model alone.
  const inactive = includeInactive ? originalSharing.filter(id => !supervisors.some(model => model.id === id)) : [];
  for (const id of inactive) profiles.push({ id, label: "Currently unavailable" });
  const warning = optionsUnavailable ? "<p>Couldn’t load eligible Supervisor Agents. Reload to try again.</p>" : "";
  if (!profiles.length) return warning;
  return `<div class="workspace-sheet agent-note-sharing">
    <strong>Share preferences and summary</strong>
    <p>Selected Supervisor Agents can read your preferences and summary when answering. Details stay private. Other models working on the request can see its time zone.</p>
    ${warning}${profiles.map(profile => shareRow(profile, sharedWith)).join("")}
  </div>`;
}

export function updatePreferences(container, editor) {
  for (const input of container.querySelectorAll("[data-note-preference]")) {
    const value = editor.preferences[input.dataset.notePreference] ?? "";
    if (input.value !== value) input.value = value;
  }
  for (const input of container.querySelectorAll("[data-note-share]")) {
    input.checked = editor.sharedWith.includes(input.dataset.noteShare);
  }
  const clock = container.querySelector("[data-note-clock]");
  if (!clock) return;
  clock.textContent = timeLabel(editor);
  clock.parentElement.hidden = !clock.textContent;
}

export function handlePreferenceInput(input, controller) {
  const { notePreference, noteShare } = input.dataset;
  if (notePreference) controller.editPreference(notePreference, input.value);
  if (noteShare) controller.shareSummary(noteShare, input.checked);
  return Boolean(notePreference || noteShare);
}
