import { createUpdateDialog } from "./update-dialog.js";

// The dashboard also loads plugins on other pages. Discover updates only
// upon entering Installed or when its installed package set changes.
export function createPluginUpdates({
  checkPluginUpdates,
  reviewPluginUpdate,
  applyPluginUpdate,
  getEnvironmentId,
  beginRuntimeMutation,
  endRuntimeMutation,
  refreshRuntimeConfig,
  onConfigurationApplied,
  onConfigurationSettled,
  onUpdated,
  render,
}) {
  const state = {
    enabled: false,
    entries: new Map(),
    checking: false,
    checkedAt: null,
    error: "",
  };
  const dialog = createUpdateDialog({
    reviewPluginUpdate,
    applyPluginUpdate,
    getEnvironmentId,
    beginRuntimeMutation,
    endRuntimeMutation,
    refreshRuntimeConfig,
    onConfigurationApplied,
    onConfigurationSettled,
    onUpdated(snapshot, message) {
      invalidateCatalog();
      onUpdated(snapshot, message);
    },
    render,
  });
  let catalog = "";
  let active = false;
  let installed = false;
  let checkedThisVisit = false;
  let environment = getEnvironmentId();
  let generation = 0;

  function invalidateCatalog() {
    generation += 1;
    checkedThisVisit = false;
    state.checking = false;
    state.entries.clear();
    state.checkedAt = null;
    state.error = "";
  }

  function canCheck() {
    if (!active || !installed || !state.enabled) return false;
    if (state.checking || dialog.isOpen()) return false;
    return environment === getEnvironmentId();
  }

  async function check(manual) {
    if (!canCheck()) return;
    if (!manual && checkedThisVisit) return;
    checkedThisVisit = true;
    const request = ++generation;
    const selected = environment;
    const current = () =>
      request === generation && selected === getEnvironmentId();
    state.checking = true;
    state.error = "";
    render();
    try {
      const result = await checkPluginUpdates({ manual }, selected);
      if (!current()) return;
      state.entries = new Map(
        result.updates.map((update) => [update.pluginId, update]),
      );
      state.checkedAt = result.checkedAt;
    } catch (error) {
      if (!current()) return;
      state.entries.clear();
      state.checkedAt = null;
      state.error = error.message || "Unable to check the Marketplace.";
    } finally {
      if (current()) {
        state.checking = false;
        if (active && installed) render();
      }
    }
  }

  function scheduleCheck() {
    // A deep link may choose Discover in the same navigation task.
    if (canCheck() && !checkedThisVisit)
      queueMicrotask(() => void check(false));
  }

  function setActive(value) {
    active = value;
    if (!active) checkedThisVisit = false;
    scheduleCheck();
  }

  function sync(manager) {
    const plugins =
      manager.snapshot?.plugins?.filter((plugin) => plugin.removable) || [];
    const next = JSON.stringify(
      plugins.map((plugin) => [plugin.id, plugin.version]),
    );
    if (environment !== getEnvironmentId() || catalog !== next) {
      environment = getEnvironmentId();
      catalog = next;
      invalidateCatalog();
      dialog.cancel();
    }
    state.enabled = Boolean(
      checkPluginUpdates &&
      reviewPluginUpdate &&
      applyPluginUpdate &&
      plugins.length,
    );
    installed = manager.activeTab === "installed";
    if (!installed) checkedThisVisit = false;
    if (!manager.busy) scheduleCheck();
  }

  function bind(root) {
    if (!state.enabled) return;
    root
      .querySelector("[data-plugin-check-updates]")
      ?.addEventListener("click", () => void check(true));
    for (const button of root.querySelectorAll("[data-plugin-review-update]")) {
      button.addEventListener("click", () => {
        const pluginId = button.dataset.pluginReviewUpdate;
        const entry = state.entries.get(pluginId);
        const ref = entry?.status === "current" ? "" : entry?.ref;
        dialog.open(root, pluginId, ref || "");
      });
    }
  }

  return { sync, bind, state, setActive, isOpen: dialog.isOpen };
}
