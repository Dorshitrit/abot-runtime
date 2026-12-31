import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { renderMemoryDialog } from "./memory-dialog.js";
import { parseMemoryTags } from "./view-model.js";

export function renderMemoryRecordEditor(view, feedback = "") {
  if (!view.editor) return "";
  const editing = view.editor.mode === "edit";
  const record = editing ? view.editorRecord : null;
  const busy = view.mutation === view.editor.mode;
  const missing = editing && !record;
  return renderMemoryDialog({
    title: editing ? "Edit memory" : "Add memory",
    titleId: "memoryRecordEditorTitle",
    busy,
    content: missing
      ? missingMemoryNotice(feedback, busy)
      : memoryEditorForm(view.editor, record, feedback, busy),
  });
}

function missingMemoryNotice(feedback, busy) {
  return `
    <div class="memory-dialog-body">
      <p role="alert">This memory is no longer in the current result set.</p>
      ${feedback}
      <footer class="memory-dialog-actions">
        <button type="button" data-memory-dialog-close ${busy ? "disabled" : ""}>Close</button>
      </footer>
    </div>
  `;
}

function memoryEditorForm(editor, record, feedback, busy) {
  const content = editor.draft?.content ?? record?.content ?? "";
  const tags = editor.draft?.tags ?? record?.tags ?? [];
  const disabled = busy ? "disabled" : "";
  const saveLabel = record ? "Save changes" : "Add memory";
  return `
    <form class="memory-dialog-body" data-memory-editor>
      <label>
        What should ABot remember?
        <textarea spellcheck="false" data-memory-editor-content rows="4" dir="auto"
          placeholder="A preference, decision or useful detail…" autofocus required ${disabled}>${escapeHtml(content)}</textarea>
      </label>
      <label>
        Tags
        <input data-memory-editor-tags type="text" dir="auto" placeholder="writing, projects"
          value="${escapeAttribute(Array.isArray(tags) ? tags.join(", ") : "")}" ${disabled} />
        <small>Separate tags with commas</small>
      </label>
      ${feedback}
      <footer class="memory-dialog-actions">
        <button type="button" data-memory-dialog-close ${disabled}>Cancel</button>
        <button class="primary-button" type="submit" ${disabled}>${busy ? "Saving…" : saveLabel}</button>
      </footer>
    </form>
  `;
}

export function readMemoryEditorInput(root) {
  const contentInput = root.querySelector("[data-memory-editor-content]");
  const tagsInput = root.querySelector("[data-memory-editor-tags]");
  const content = String(contentInput?.value ?? "").trim();
  if (!content) {
    contentInput?.setCustomValidity("Enter something for ABot to remember.");
    contentInput?.reportValidity();
    return null;
  }
  contentInput?.setCustomValidity("");
  return Object.freeze({
    content,
    tags: Object.freeze(parseMemoryTags(tagsInput?.value)),
  });
}
