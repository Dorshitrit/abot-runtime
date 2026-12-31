import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { renderMemoryIcon } from "./icons.js";

export function renderMemoryDialog({ title, titleId, busy, content }) {
  const id = escapeAttribute(titleId);
  return `
    <dialog class="memory-dialog" data-memory-dialog aria-labelledby="${id}">
      <header class="memory-dialog-heading">
        <h2 id="${id}">${escapeHtml(title)}</h2>
        <button class="memory-icon-button" type="button" data-memory-dialog-close
          aria-label="Close" ${busy ? "disabled" : ""}>${renderMemoryIcon("close")}</button>
      </header>
      ${content}
    </dialog>
  `;
}

export function mountMemoryDialog(root, onCancel) {
  const dialog = root.querySelector("[data-memory-dialog]");
  if (!dialog) return;
  const closeButton = dialog.querySelector("[data-memory-dialog-close]");

  function cancel(event) {
    if (event.defaultPrevented) return;
    event.preventDefault();
    if (event.isComposing || closeButton.disabled) return;
    onCancel();
  }

  dialog.querySelectorAll("[data-memory-dialog-close]").forEach((button) => {
    button.addEventListener("click", cancel);
  });
  dialog.addEventListener("cancel", cancel);
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "Escape") cancel(event);
  });
  syncMemoryDialog(dialog);
  watchMemoryPanel(root, dialog);
}

// A native modal would otherwise keep the page inert after a workspace change.
function syncMemoryDialog(dialog) {
  if (dialog.isConnected === false) return;
  if (dialog.closest("[hidden], [inert]")) return dialog.close();
  if (dialog.open) return;
  dialog.showModal();
  dialog.querySelector("[autofocus]")?.focus({ preventScroll: true });
}

function watchMemoryPanel(root, dialog) {
  const Observer = root.ownerDocument?.defaultView?.MutationObserver;
  if (!Observer) return;
  const observer = new Observer(() => {
    if (!dialog.isConnected) return observer.disconnect();
    syncMemoryDialog(dialog);
  });
  const visibility = { attributes: true, attributeFilter: ["hidden", "inert"] };
  observer.observe(root, { ...visibility, childList: true });
  for (let panel = root.parentElement; panel; panel = panel.parentElement) {
    observer.observe(panel, visibility);
  }
}
