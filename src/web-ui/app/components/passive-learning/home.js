import { sparkOrbit } from "../spark-orbit.js";
import { createHomePopup } from "../dashboard/home-popup.js";
import { hasCollectionAccess, needsCollectionConsentReview } from "./collection-access.js";
import { agentMarkup, renderAgent } from "./agent-view.js";
import { createAgentMotion } from "./agent-motion.js";
import { learningFailurePresentation } from "./presentation.js";
import { homeActivityStartPatch, readActivityPermissions } from "./activity-controls.js";
import { macCollectionRestartNoticeMarkup, renderMacCollectionRestartNotice, handleMacCollectionRestartClick } from "./macos-collection-restart-notice.js";

function canStartHomeLearning(snapshot) {
  if (!homeActivityStartPatch(snapshot)) return false;
  if (snapshot.statusError || learningFailurePresentation(snapshot.status))
    return false;
  if (readActivityPermissions(snapshot.status.preferences).collection)
    return hasCollectionAccess(snapshot.hostConnection);
  return true;
}

function homeLearningActionLabel(snapshot) {
  if (needsCollectionConsentReview(snapshot.status)) return "Review collection access";
  if (hasIndependentHomeActivity(snapshot.status)) return "Open ABot Spark";
  return canStartHomeLearning(snapshot)
    ? "Start ABot Spark"
    : "Set up ABot Spark";
}

export function hasIndependentHomeActivity(status) {
  if (status?.preferences?.enabled) return true;
  if (status?.preferences?.proactiveEnabled) return true;
  if (status?.preferences?.modelProfileId && !status.preferences.processingPaused) return true;
  return Boolean(status?.processing);
}

export function createPassiveLearningHome({
  actions,
  openLearning,
  openSetup = openLearning,
}) {
  let root = null;
  let renderedSnapshot = {};
  let motion;
  let disclosure;
  let onRendered = () => {};

  function mount(nextRoot, notify = () => {}) {
    onRendered = notify;
    if (root === nextRoot) return;
    disclosure?.close();
    disclosure = null;
    motion?.dispose();
    root?.removeEventListener("click", handleClick);
    root = nextRoot;
    if (!root) return;
    root.innerHTML = `<button type="button" class="home-spark-trigger home-popup-trigger" data-learning-details aria-expanded="false" aria-controls="home-spark-detail">
      ${sparkOrbit}<strong>ABot Spark</strong><span data-learning-summary>Connecting</span>
      <svg class="home-spark-chevron" aria-hidden="true" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"></path></svg>
    </button>
    ${macCollectionRestartNoticeMarkup()}
    <div class="home-learning-agent home-popup-panel" id="home-spark-detail">${agentMarkup({
      compact: true,
      actionMarkup: '<button type="button" class="home-text-button" data-learning-open><span>Open ABot Spark</span><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 12h16m-6-6 6 6-6 6"></path></svg></button>',
    })}</div>
    <p class="home-learning-status" data-learning-status hidden></p>`;
    root.addEventListener("click", handleClick);
    motion = createAgentMotion(root);
    disclosure = createHomePopup({
      trigger: root.querySelector("[data-learning-details]"),
      panel: root.querySelector(".home-learning-agent"),
    });
  }

  function handleClick(event) {
    const details = event.target.closest("[data-learning-details]");
    if (details && root.contains(details)) {
      disclosure.toggle();
      return;
    }
    if (handleMacCollectionRestartClick(root, event, actions)) return;
    const button = event.target.closest("[data-learning-open]");
    if (!button || !root.contains(button) || button.disabled) return;
    const snapshot = actions?.snapshot?.() ?? renderedSnapshot;
    if (snapshot.saving || snapshot.loadingStatus) return;
    disclosure.close({ restoreFocus: true });
    if (needsCollectionConsentReview(snapshot.status)) {
      void actions.configure({ enabled: true });
      return;
    }
    if (hasIndependentHomeActivity(snapshot.status)) {
      openLearning();
      return;
    }
    if (!canStartHomeLearning(snapshot)) {
      openSetup();
      return;
    }
    void actions.configure(homeActivityStartPatch(snapshot));
  }

  function render(snapshot) {
    if (snapshot.homeActive === false || snapshot.environmentId !== renderedSnapshot.environmentId) disclosure?.close();
    renderedSnapshot = snapshot;
    if (!root) return;
    renderMacCollectionRestartNotice(root, snapshot);
    const state = renderAgent(root, snapshot);
    const summary = root.querySelector("[data-learning-summary]");
    const consent = needsCollectionConsentReview(snapshot.status);
    summary.textContent = consent ? "Review collection access" : state.shortLabel || state.label;
    summary.setAttribute("data-tone", consent ? "attention" : state.mode);
    motion?.update(snapshot);
    root.hidden = false;
    const action = root.querySelector("[data-learning-open]");
    action.querySelector("span").textContent = homeLearningActionLabel(snapshot);
    action.disabled = Boolean(snapshot.saving || snapshot.loadingStatus);
    const error = root.querySelector("[data-learning-status]");
    error.textContent = snapshot.statusError || "";
    error.hidden = !snapshot.statusError;
    onRendered();
  }

  return Object.freeze({ mount, render });
}
