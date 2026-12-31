import { preferenceFields, summarySharing, updatePreferences } from "../agent-note-preferences.js";

function notesField(key, label, help, rows) {
  const id = "tables-notes-" + key;
  return `<section class="tables-notes">
      <div class="tables-line">
        <label for="${id}"><strong>${label}</strong></label>
        <span id="${id}-count" data-notes-count="${key}"></span>
      </div>
      <p id="${id}-help" class="tables-muted">${help}</p>
      <textarea id="${id}" data-notes="${key}" dir="auto" rows="${rows}" aria-describedby="${id}-help ${id}-count"></textarea>
    </section>`;
}

function notesMarkup(editor) {
  return `<section class="agent-note-profile">
      <div class="tables-line">
        <h4>Personal preferences</h4>
        <small><svg aria-hidden="true" viewBox="0 0 24 24"><rect x="5" y="10" width="14" height="11" rx="2"></rect>
          <path d="M8 10V7a4 4 0 0 1 8 0v3M12 14v3"></path></svg> Only you can edit</small>
      </div>
      ${preferenceFields(editor)}
      ${summarySharing(editor, true)}
    </section>
    ${notesField("notes", "Summary", "An Execution Agent with access sees this automatically when there’s room in the chat.", 3)}
    ${notesField("details", "Details", "An Execution Agent with access can look these up when needed.", 4)}
    <p class="tables-muted">To clear either field, save it empty.</p>`;
}

function updateField(display, key, { value, count, limit, tooLong }) {
  const input = display.querySelector(`[data-notes="${key}"]`);
  if (input.value !== value) input.value = value;
  input.setAttribute("aria-invalid", String(tooLong));
  const counter = display.querySelector(`[data-notes-count="${key}"]`);
  counter.textContent = `${count.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")}` + (tooLong ? " · Shorten to save" : "");
  counter.className = tooLong ? "tables-danger" : "tables-muted";
}

export function renderNotes(display, editor, incremental) {
  if (!incremental || !display.querySelector("[data-notes]")) display.innerHTML = notesMarkup(editor);
  updatePreferences(display, editor);
  updateField(display, "notes", editor.notes);
  updateField(display, "details", editor.details);
}
