import { renderToolSandboxControl } from "../tool-sandbox-control.js";

export function renderPluginSandboxDialog(file, renderFileActions) {
  if (!file?.exists || !file.revision || !file.config || file.invalidJson) return "";
  const settings = renderToolSandboxControl({
    enabled: file.config.toolSandboxEnabled === true,
    actions: `<div data-sandbox-draft hidden>${renderFileActions(file)}</div>`,
  });
  return `<dialog id="pluginSandboxDialog" class="confirmation-dialog plugin-sandbox-dialog" aria-labelledby="pluginSandboxTitle">
    <div class="confirmation-content">
      <header class="confirmation-heading">
        <h2 id="pluginSandboxTitle">Terminal sandbox</h2>
        <button type="button" class="confirmation-close" aria-label="Close sandbox settings">×</button>
      </header>
      ${settings}
      <p class="plugin-sandbox-error error-text" role="alert"></p>
    </div>
  </dialog>`;
}

export function syncPluginSandboxTrigger(root) {
  const button = root.querySelector("#pluginSandboxTrigger");
  const dialog = root.querySelector("#pluginSandboxDialog");
  if (!button || !dialog) return;
  const enabled = dialog.querySelector("#configToolSandbox").checked;
  const pending = dialog.querySelector(".config-file-status.dirty");
  const status = enabled ? "On" : "Off";
  const detail = pending ? `${status} · Unsaved` : status;
  button.toggleAttribute("data-pending", Boolean(pending));
  button.querySelector("span").textContent = detail;
  button.setAttribute("aria-label", `Sandbox settings, ${detail}`);
}

// The plugin list rerenders independently of the Runtime configuration form.
export function mountPluginSandboxTrigger(root) {
  const slot = root.querySelector("[data-plugin-sandbox-slot]");
  if (!slot) return;
  const panel = root.closest?.("#configPluginsPanel");
  const dialog = panel?.querySelector("#pluginSandboxDialog");
  if (!dialog) return;
  slot.innerHTML = `<button type="button" id="pluginSandboxTrigger" class="plugin-sandbox-trigger" aria-haspopup="dialog" aria-controls="pluginSandboxDialog">
    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10"/></svg>
    Sandbox <span></span>
    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>
  </button>`;
  slot.querySelector("button").addEventListener("click", () => dialog.showModal());
  syncPluginSandboxTrigger(panel);
}

export function createPluginSandboxDialog(root) {
  const current = () => root.querySelector("#pluginSandboxDialog");

  function open() {
    const dialog = current();
    if (!dialog || dialog.open) return;
    dialog.showModal();
  }

  function showError(message) {
    const dialog = current();
    if (!dialog?.open) return;
    dialog.querySelector(".plugin-sandbox-error").textContent = message;
  }

  function mount(restoreOpen) {
    const dialog = current();
    if (!dialog) return;
    dialog.querySelector(".confirmation-close").addEventListener("click", () => dialog.close());
    dialog.addEventListener("keydown", (event) => {
      if (event.key === "Escape") event.stopPropagation();
    });
    dialog.addEventListener("close", () => {
      if (dialog !== current() || dialog.open) return;
      root.querySelector("#pluginSandboxTrigger")?.focus({ preventScroll: true });
    });
    dialog.addEventListener("click", (event) => {
      if (event.target.closest("[data-config-action]")) showError("");
    });
    if (restoreOpen) open();
  }

  return {
    mount, open, showError,
    isOpen: () => Boolean(current()?.open),
    close: () => current()?.close(),
  };
}
