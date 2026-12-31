/** Two separate destructive actions; the controller owns final confirmation. */
export function createRuntimeMaintenanceView(root, onReset) {
  root.innerHTML = `<section class="runtime-maintenance" aria-labelledby="runtimeMaintenanceTitle">
    <h3 id="runtimeMaintenanceTitle">Data management</h3>
    <p data-maintenance-scope></p>
    <div class="runtime-maintenance-actions">
      <div>
        <div><strong>Conversations</strong><p id="sessionsImpact">Includes uploads, attached schedules and ABot Spark chat history.</p></div>
        <button type="button" class="workspace-action runtime-maintenance-delete" aria-describedby="sessionsImpact" data-runtime-reset="sessions">Delete sessions</button>
      </div>
      <div>
        <div><strong>Runtime logs</strong><p id="logsImpact">Includes the current log and its rotated archives.</p></div>
        <button type="button" class="workspace-action runtime-maintenance-delete" aria-describedby="logsImpact" data-runtime-reset="logs">Delete logs</button>
      </div>
    </div>
    <p class="runtime-maintenance-status" role="status" aria-live="polite" data-maintenance-status></p>
  </section>`;
  const scope = root.querySelector("[data-maintenance-scope]");
  const status = root.querySelector("[data-maintenance-status]");
  const buttons = [...root.querySelectorAll("[data-runtime-reset]")];
  for (const button of buttons) button.addEventListener("click", () => void onReset(button.dataset.runtimeReset));
  return {
    render(snapshot) {
      root.hidden = !snapshot.available;
      scope.textContent = `Changes apply to ${snapshot.environmentId || "the selected environment"}. Each deletion requires confirmation.`;
      status.textContent = snapshot.message;
      status.classList.toggle("error-text", snapshot.failed);
      for (const button of buttons) button.disabled = snapshot.pending || !snapshot.environmentId;
    },
  };
}
