import { sparkOrbit } from "../spark-orbit.js";

function activityDisclosure(phase, name, action) {
  const processing = phase === "processing";
  return `<details class="spark-activity" name="spark-activities" data-agent-phase="${phase}"${processing ? " data-agent-processing-phase" : ""}>
    <summary><span>${name}</span><span class="spark-activity-state" data-activity-summary="${phase}" aria-live="polite"></span>
      <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4"></path></svg>
    </summary>
    <div class="spark-activity-panel">
      <div class="spark-activity-heading"><strong>${name}</strong>
        <span data-agent-${phase}${phase === "collection" ? " data-learning-state" : ""}></span>
      </div>
      <p data-agent-${phase}-time></p>
      ${processing ? '<p data-learning-schedule-summary></p>' : ""}
      <button type="button" ${action} disabled></button>
    </div>
  </details>`;
}

export function activityHeaderMarkup() {
  return `<div class="spark-activity-bar">
    <h3 tabindex="-1" data-learning-heading>${sparkOrbit}Spark</h3>
    <div class="spark-activities" role="group" aria-label="Spark controls">
      ${activityDisclosure("collection", "Collection", "data-learning-toggle")}
      ${activityDisclosure("processing", "Learning", "data-learning-processing-toggle")}
      ${activityDisclosure("proactive", "Proactive", "data-learning-proactive-toggle")}
    </div>
  </div>
  <p class="spark-activity-notice" role="status" data-agent-description hidden></p>`;
}

// Native details owns disclosure state and keyboard activation. Dismiss only
// the open panel, without consuming the workspace's normal Escape otherwise.
export function bindActivityDisclosures(root) {
  const doc = root.ownerDocument;
  const panels = [...root.querySelectorAll(".spark-activity")];
  const opened = () => panels.find(panel => panel.open);
  let environment;

  function dismissOutside(event) {
    const panel = opened();
    if (panel && !panel.contains(event.target)) panel.open = false;
  }

  function closeAndFocus(panel) {
    panel.open = false;
    panel.querySelector("summary").focus({ preventScroll: true });
  }

  function escape(event) {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    const panel = opened();
    if (!panel) return;
    event.preventDefault();
    closeAndFocus(panel);
  }

  function beforeAction(event) {
    const panel = opened();
    if (panel?.contains(event.target) && event.target.closest("button")) closeAndFocus(panel);
  }

  doc.addEventListener?.("pointerdown", dismissOutside, true);
  doc.addEventListener?.("focusin", dismissOutside);
  root.addEventListener("keydown", escape);
  root.addEventListener("click", beforeAction);
  return {
    update(snapshot) {
      const dismiss = snapshot.learningActive === false || environment !== snapshot.environmentId;
      environment = snapshot.environmentId;
      if (!dismiss) return;
      for (const panel of panels) panel.open = false;
    },
    dispose() {
      doc.removeEventListener?.("pointerdown", dismissOutside, true);
      doc.removeEventListener?.("focusin", dismissOutside);
      root.removeEventListener("keydown", escape);
      root.removeEventListener("click", beforeAction);
    },
  };
}
