import { spaceElement } from "./discussion.js";

/** A single modal is scoped to the selected Space; late responses cannot reopen a dismissed invitation. */
export function createSpaceDialog(root) {
  let current = null;
  function close() {
    current?.close();
  }
  function open({ title, description, fields, submitLabel, submit, onResult, notice, saveDraft }) {
    close();
    const dialog = document.createElement("dialog");
    dialog.className = "spaces-dialog";
    dialog.setAttribute("aria-label", title);
    current = dialog;
    const form = document.createElement("form");
    const heading = spaceElement("h2", title);
    form.append(heading);
    if (description) form.append(spaceElement("p", description, "spaces-muted"));
    const inputs = new Map();
    function values() {
      return Object.fromEntries(Array.from(inputs, ([key, input]) => [key, input.value]));
    }
    for (const field of fields) {
      const label = spaceElement("label", field.label + (field.optional && !field.readonly ? " (optional)" : ""));
      const input = document.createElement(field.long ? "textarea" : "input");
      if (field.long) input.rows = 5;
      input.value = field.value ?? "";
      input.required = !field.optional;
      if (field.limit) input.maxLength = field.limit;
      input.dir = "auto";
      input.readOnly = Boolean(field.readonly);
      input.autocomplete = "off";
      label.append(input);
      form.append(label);
      inputs.set(field.key, input);
      input.addEventListener("input", () => saveDraft?.(values()));
    }
    const error = spaceElement("p", undefined, "spaces-dialog-error");
    error.setAttribute("role", "alert");
    error.hidden = true;
    const actions = spaceElement("div", undefined, "spaces-dialog-actions");
    const cancel = spaceElement("button", submitLabel ? "Cancel" : "Close");
    cancel.className = "workspace-link";
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const commit = spaceElement("button", submitLabel, "workspace-action primary-button");
    commit.type = "submit";
    actions.append(cancel);
    if (submitLabel) actions.append(commit);
    if (notice) form.append(spaceElement("p", notice, "spaces-muted"));
    form.append(error, actions);
    dialog.append(form);
    root.append(dialog);
    dialog.addEventListener("close", () => {
      if (current === dialog) current = null;
      // This also drops any single-use invitation from the DOM.
      dialog.remove();
    }, { once: true });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!submit || commit.disabled) return;
      const payload = values();
      const empty = fields.find(field => !field.optional && !payload[field.key]?.trim());
      if (empty) {
        error.textContent = empty.label + " cannot be blank.";
        error.hidden = false;
        inputs.get(empty.key).focus();
        return;
      }
      commit.disabled = true;
      for (const input of inputs.values()) input.disabled = true;
      error.hidden = true;
      try {
        const result = await submit(payload);
        if (current !== dialog || !dialog.open) return;
        if (onResult) onResult(result, dialog);
        else dialog.close();
      } catch (failure) {
        if (current !== dialog || !dialog.open) return;
        error.textContent = failure.message;
        error.hidden = false;
      } finally {
        commit.disabled = false;
        for (const input of inputs.values()) input.disabled = false;
      }
    });
    dialog.showModal();
    return dialog;
  }
  return { open, close };
}

export function showSpaceInvitation({ invitation }, dialog) {
  const title = spaceElement("h2", "Agent invitation");
  const description = spaceElement("p", "Paste this invitation into the agent’s own chat. Copy it before closing.", "spaces-muted");
  const input = document.createElement("textarea");
  input.readOnly = true;
  input.dir = "auto";
  input.rows = 7;
  input.setAttribute("aria-label", "One-time invitation");
  input.value = invitation;
  const copy = spaceElement("button", "Copy invitation", "workspace-action primary-button");
  const close = spaceElement("button", "Close", "workspace-link");
  const feedback = spaceElement("p");
  feedback.setAttribute("role", "status");
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      feedback.textContent = "Invitation copied.";
    } catch {
      input.focus();
      input.select();
      feedback.textContent = "Text selected. Use the Copy command.";
    }
  });
  close.addEventListener("click", () => dialog.close());
  const actions = spaceElement("div", undefined, "spaces-dialog-actions");
  actions.append(close, copy);
  dialog.replaceChildren(title, description, input, actions, feedback);
  copy.focus();
}
