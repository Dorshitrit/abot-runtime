/** Explicit application of saved files; presentation never stops an owner itself. */
export function createRuntimeConfigActivation({
  root,
  getWorkspace,
  apply,
  refresh,
  getEnvironmentId,
  onAppliedSettled = () => true,
}) {
  if (!root?.ownerDocument) return { markPending() {}, markApplied() {}, reviewPending() {} };
  const panel = root.ownerDocument.createElement("section");
  panel.className = "runtime-config-activation";
  panel.setAttribute("aria-label", "Restart runtime with saved configuration");
  panel.innerHTML =
    '<p role="status" aria-live="polite">Restart with saved settings across environments when idle.</p><button type="button">Restart runtime</button>';
  const status = panel.querySelector("p");
  const button = panel.querySelector("button");
  root.append(panel);
  let busy = false;

  let memoryPending = false;
  let otherPending = false;

  function markPending(scope) {
    if (scope === "memory") memoryPending = true;
    else otherPending = true;
    status.textContent = "Changes saved. Restart to apply them.";
    button.textContent = "Apply & restart";
  }

  function setMemoryPending(pending) {
    if (busy || memoryPending === pending) return;
    if (pending) return markPending("memory");
    memoryPending = false;
    if (otherPending) return;
    status.textContent = "Restart with saved settings across environments when idle.";
    button.textContent = "Restart runtime";
  }

  function reviewPending() {
    if (busy) return;
    button.textContent = "Apply & restart";
    status.textContent = "Restart to apply these changes and all other saved settings across environments when idle.";
    button.focus();
    panel.scrollIntoView?.({ block: "nearest" });
  }

  function markApplied() {
    memoryPending = false;
    otherPending = false;
    status.textContent = "Saved changes are now active.";
    button.textContent = "Restart runtime";
  }

  async function applySavedConfiguration() {
    if (busy) return;
    const workspace = getWorkspace();
    if (!workspace?.beginExternalRuntimeMutation("saved configuration")) return;
    const environment = getEnvironmentId();
    busy = true;
    button.disabled = true;
    status.textContent = "Restarting with saved settings…";
    try {
      const result = await restartSavedConfiguration(workspace, environment);
      if (!result?.activated) return;
      if (environment !== getEnvironmentId()) return;
      const settled = await onAppliedSettled(result);
      if (settled !== false) return;
      if (environment !== getEnvironmentId()) return;
      status.textContent =
        "Runtime restarted. Finish your current edits, then refresh configuration to update environments.";
    } catch {
      if (environment !== getEnvironmentId()) return;
      status.textContent =
        "Runtime restarted. Refresh configuration to update this view.";
    } finally {
      busy = false;
      button.disabled = false;
    }
  }

  async function restartSavedConfiguration(workspace, environment) {
    let activated = false;
    let refreshed = false;
    try {
      const result = await apply();
      if (environment !== getEnvironmentId()) return;
      if (result?.activation?.status !== "ready") {
        status.textContent =
          result?.activation?.message ||
          "The runtime could not restart yet. Try again when it is idle.";
        return;
      }
      activated = true;
      refreshed = await refresh() !== false;
      if (environment !== getEnvironmentId()) return;
      status.textContent =
        refreshed === false
          ? "Runtime restarted. Refresh configuration to update this view."
          : "Runtime restarted. Saved settings are now active.";
    } catch (error) {
      if (environment !== getEnvironmentId()) return;
      if (activated) {
        status.textContent =
          "Runtime restarted. Refresh configuration to update this view.";
      } else {
        status.textContent =
          error instanceof Error
            ? error.message
            : "The runtime could not restart. Try again.";
      }
    } finally {
      if (activated) {
        memoryPending = false;
        otherPending = false;
        button.textContent = "Restart runtime";
      }
      workspace.endExternalRuntimeMutation();
      if (environment !== getEnvironmentId()) {
        status.textContent =
          "Environment changed. Restart with saved settings when idle.";
        button.textContent = "Restart runtime";
      }
    }
    return { activated, refreshed };
  }

  button.addEventListener("click", applySavedConfiguration);
  return { markPending, markApplied, reviewPending, setMemoryPending };
}
