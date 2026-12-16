import { icon, iconButton } from "./controls.js";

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

function notesMarkup() {
  return `<div class="tables-line">
      <div class="tables-actions"><button data-do="catalog">${icon("back")}All tables</button><h3>Agent Notes</h3></div>
      ${iconButton("refresh", "sync", "Refresh Agent Notes")}
    </div>
    ${notesField("notes", "Summary", "Keep the essentials here. With agent access on, the agent sees this summary automatically when there’s room in the chat.", 5)}
    ${notesField("details", "Details", "Stored separately. The agent reads this information only when it requests it.", 9)}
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

export function renderNotes(display, editor) {
  if (!display.querySelector("[data-notes]")) display.innerHTML = notesMarkup();
  updateField(display, "notes", editor.notes);
  updateField(display, "details", editor.details);
}
