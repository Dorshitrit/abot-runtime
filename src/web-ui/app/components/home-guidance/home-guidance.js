import { createHomePopup } from "../dashboard/home-popup.js";
import { createSystemHostVisibility } from "../system-host/visibility.js";
import { hasIndependentHomeActivity } from "../passive-learning/home.js";
import { selectHomeSuggestion } from "./suggestion-policy.js";
import { createHomeGuidancePreferences } from "../../services/home-guidance-preferences.js";
import { createDailyMemoryReview } from "../../controllers/daily-memory-review.js";
import { createDailyReviewDialog } from "./daily-review.js";
import { createDailyReviewEntry } from "./daily-review-entry.js";
import { workspaceStorage } from "../../services/workspace-state.js";

// The passive memory suggestion shares Home’s disclosure behavior. Other suggestions stay in the timeline.
function mountMemoryTip(host, panel) {
  host.innerHTML = `<button type="button" class="home-popup-trigger" data-guidance-trigger aria-expanded="false" aria-controls="homeGuidancePanel">
    <svg aria-hidden="true" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linejoin="round" viewBox="0 0 24 24">
      <path d="M12 6c-3-2-6-2-9-1v14c3-1 6-1 9 1m0-14c3-2 6-2 9-1v14c-3-1-6-1-9 1V6Z"/>
      <path d="M6 9h3m-3 4h3m6-4h3m-3 4h3"/>
    </svg>
    <strong>Memory</strong><span>Set up</span>
    <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></svg>
  </button>`;
  const trigger = host.querySelector("[data-guidance-trigger]");
  const popup = createHomePopup({ trigger, panel });
  trigger.addEventListener("click", popup.toggle);
  return popup;
}

export function createHomeGuidance({ container, homeRegion, client, getEnvironmentId,
  getLearningSnapshot, getConnectionState, supportsConnection, refreshConnection,
  onOpen, isRuntimeReady = () => true, storage }) {
  const documentRoot = container?.ownerDocument;
  if (!documentRoot) return { render() {}, dispose() {} };
  const preferenceStorage = storage ?? workspaceStorage();
  const preferences = createHomeGuidancePreferences(preferenceStorage);
  const root = documentRoot.createElement("aside");
  root.setAttribute("id", "homeGuidancePanel");
  root.hidden = true;
  root.setAttribute("aria-label", "Setup suggestion");
  root.innerHTML = `<div class="home-guidance-copy"><h3 class="home-row-title"></h3><p class="home-row-detail"></p></div>
    <button type="button" class="home-text-button" data-guidance-open></button>
    <button type="button" class="home-text-button" data-guidance-dismiss aria-label="Dismiss this suggestion" title="Hide this suggestion"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8m0-8-8 8" /></svg><span>Dismiss this suggestion</span></button>`;
  const reviewEntry = createDailyReviewEntry({ container, onOpen: openMemoryReview });
  const resources = container.querySelector("[data-dashboard-resources]");
  const memoryHost = container.querySelector("[data-dashboard-memory]");
  const popup = memoryHost && mountMemoryTip(memoryHost, root);

  function mountBanner() {
    root.className = "home-guidance";
    if (resources?.parentElement === container) container.insertBefore(root, resources);
    else container.prepend(root);
  }
  mountBanner();
  function placeSuggestion() {
    if (!memoryHost) return;
    const showTip = !root.hidden && selected.id === "memory";
    memoryHost.hidden = !showTip;
    if (!showTip) popup.close();
    if (root.hidden) return;
    if (showTip && root.parentElement !== memoryHost) {
      root.className = "home-popup-panel";
      memoryHost.append(root);
    }
    if (!showTip && root.parentElement !== container) mountBanner();
  }
  let environment = getEnvironmentId();
  let revision = 0;
  let memory = null;
  let plugins = null;
  let visible = false;
  let loaded = false;
  let loading = false;
  let disposed = false;
  let hiddenThisVisit = false;
  let selected = null;
  let reviewDismissed = false;
  let openingReview = false;
  let review;
  const dialog = createDailyReviewDialog({ container,
    onDecision: (action) => review.decide(action),
    onDismiss: () => { reviewDismissed = true; render(); },
  });
  review = createDailyMemoryReview({ client, getEnvironmentId, preferences, render: (snapshot) => {
    dialog.render(snapshot);
    if (canOfferDailyReview(snapshot) && dialog.canOpen()) void offerReview();
    renderSuggestion();
  } });
  root.querySelector("[data-guidance-open]").addEventListener("click", () => {
    if (root.hidden || !selected) return;
    popup?.close({ restoreFocus: true });
    onOpen(selected.id);
  });
  root.querySelector("[data-guidance-dismiss]").addEventListener("click", async () => {
    if (root.hidden || !selected) return;
    const target = environment;
    try { await preferences.dismiss(environment, selected.id); }
    catch { return; }
    if (target !== environment || disposed) return;
    const moveFocus = memoryHost?.contains(documentRoot.activeElement);
    hiddenThisVisit = true;
    renderSuggestion();
    if (moveFocus) {
      const next = [...container.querySelectorAll(".home-popup-trigger, .home-error-trigger, [data-home-widget]")]
        .find(button => !button.disabled && !button.closest("[hidden]") && button.getClientRects?.().length);
      next?.focus({ preventScroll: true });
    }
  });
  const visibility = createSystemHostVisibility({ documentRoot, getRoot: () => homeRegion,
    isActive: () => Boolean(homeRegion), onChange: visibilityChanged });

  async function loadSuggestions() {
    if (loading || disposed || !visible || !isRuntimeReady()) return;
    loading = true;
    const operation = ++revision;
    const target = getEnvironmentId();
    const [memoryRead, pluginsRead] = await Promise.allSettled([
      client.loadLongTermMemoryStatus(target), client.getRuntimePlugins(target),
    ]);
    if (operation !== revision || target !== getEnvironmentId() || disposed) return;
    memory = memoryRead.status === "fulfilled" ? memoryRead.value?.status : null;
    plugins = pluginsRead.status === "fulfilled" ? pluginsRead.value : null;
    loading = false;
    loaded = true;
    render();
  }
  function renderSuggestion() {
    reviewEntry.render({ visible: canShowMemoryReviewEntry(),
      remaining: review?.snapshot().remaining || 0, loading: openingReview });
    selected = selectHomeSuggestion({ memory, plugins,
      connection: supportsConnection() ? getConnectionState() : null,
      dismissed: preferences.dismissed(environment) });
    root.hidden = !visible || !isRuntimeReady() || hiddenThisVisit || dialog.isOpen() || !selected;
    placeSuggestion();
    if (root.hidden) return;
    root.querySelector("h3").textContent = selected.title;
    root.querySelector("p").textContent = selected.description;
    root.querySelector("[data-guidance-open]").textContent = selected.action;
  }
  function hasCurrentLearningActivity() {
    const learning = getLearningSnapshot();
    if (learning?.environmentId !== environment || learning.statusError) return false;
    return hasIndependentHomeActivity(learning.status);
  }
  function canReviewSavedMemories() {
    if (disposed || !visible || !isRuntimeReady()) return false;
    if (memory?.enabled === false) return false;
    if (memory?.available === false) return false;
    if (hasCurrentLearningActivity()) return true;
    return memory?.enabled === true && memory?.available !== false;
  }
  function canShowMemoryReviewEntry() {
    if (!canReviewSavedMemories() || dialog.isOpen()) return false;
    return review?.snapshot().remaining > 0;
  }
  function canOfferDailyReview(snapshot) {
    if (!visible || reviewDismissed || !snapshot.remaining) return false;
    return hasCurrentLearningActivity();
  }
  async function offerReview() {
    const target = environment;
    try {
      if (!await review.markOffered()) return;
      if (target !== getEnvironmentId() || !canOfferDailyReview(review.snapshot())) return;
      if (dialog.canOpen()) dialog.open();
    } catch { /* The shared storage failure remains visible; no success is claimed. */ }
  }
  async function openMemoryReview() {
    if (openingReview || !canReviewSavedMemories() || !dialog.canOpen()) return;
    const operation = revision;
    const target = environment;
    openingReview = reviewDismissed = true;
    renderSuggestion();
    const loadedReview = await review.loadForReview();
    if (disposed || operation !== revision || target !== getEnvironmentId()) return;
    openingReview = false;
    if (loadedReview && canReviewSavedMemories() && dialog.canOpen()) {
      try { await review.markOffered(); }
      catch { return; }
      if (disposed || operation !== revision || target !== getEnvironmentId()) return;
      if (!canReviewSavedMemories() || !dialog.canOpen()) return;
      dialog.open();
    }
    renderSuggestion();
  }
  function syncEnvironment() {
    const next = getEnvironmentId();
    if (next === environment) return;
    revision += 1;
    popup?.close();
    environment = next;
    memory = plugins = null;
    loaded = loading = hiddenThisVisit = reviewDismissed = openingReview = false;
    dialog.hide();
    review.reset();
  }
  function render() {
    if (disposed) return;
    syncEnvironment();
    if (visible && !loaded && !loading) void loadSuggestions();
    const canReview = canReviewSavedMemories();
    review.update(canReview);
    if (!canReview) dialog.hide();
    renderSuggestion();
  }
  function visibilityChanged() {
    if (disposed) return;
    const next = visibility.isVisible();
    if (next === visible) return;
    visible = next;
    if (visible) {
      hiddenThisVisit = reviewDismissed = false;
      loaded = false;
      if (supportsConnection()) void refreshConnection();
    } else {
      openingReview = false;
      dialog.hide();
    }
    render();
  }
  visibility.watch();
  visibilityChanged();
  function dispose() {
    disposed = true;
    revision += 1;
    review.reset();
    visibility.dispose();
    dialog.dispose();
    reviewEntry.dispose();
    popup?.close();
    if (memoryHost) { memoryHost.hidden = true; memoryHost.replaceChildren(); }
    root.remove();
  }
  return { render, dispose };
}
