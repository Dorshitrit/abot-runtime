import { createSandboxHostControl } from "../tool-sandbox-host.js";
import { createSetupToolSandbox } from "./tool-sandbox.js";
import { escapeHtml } from "../../lib/text-format.js";
import { pluginBlockReason, pluginsPerPage, renderPluginFooter, renderPluginPicker, renderPluginReview } from "./plugin-pages.js";

export function createSetupPluginStep({
  container,
  getEnvironmentId,
  loadPlugins,
  toolSandboxClient,
  setPlugin,
  onChange,
}) {
  const state = {
    snapshot: null,
    page: 0,
    view: "pick",
    loaded: false,
    busy: false,
    error: "",
    message: "",
  };
  const host = createSandboxHostControl(toolSandboxClient);
  const sandbox = createSetupToolSandbox(toolSandboxClient);
  const sandboxReloadMessage = "Could not confirm the sandbox preference. Reload the selection before continuing.";
  const expanded = new Set();
  let generation = 0;
  let focusTarget = null;
  const isCurrentPluginOperation = (revision, environment) =>
    revision === generation && environment === getEnvironmentId();

  function reset() {
    generation += 1;
    host.mount(null);
    sandbox.reset();
    expanded.clear();
    focusTarget = null;
    Object.assign(state, {
      snapshot: null,
      page: 0,
      view: "pick",
      loaded: false,
      busy: false,
      error: "",
      message: "",
    });
  }

  function receiveSnapshot(snapshot) {
    const plugins = snapshot.plugins.filter((plugin) => plugin.onboardingAvailable === true);
    state.snapshot = { ...snapshot, plugins };
    state.page = Math.min(state.page, Math.max(0, Math.ceil(plugins.length / pluginsPerPage) - 1));
  }

  function onLastPage() {
    return (state.page + 1) * pluginsPerPage >= (state.snapshot?.plugins.length ?? 0);
  }

  function navigate(view, page = state.page) {
    state.view = view;
    state.page = page;
    state.message = "";
    focusTarget = null;
    onChange({ focus: true });
  }

  function next() {
    if (!state.loaded || state.busy || state.error) return true;
    if (state.view === "review") return false;
    if (onLastPage()) navigate("review");
    else navigate("pick", state.page + 1);
    return true;
  }

  function back() {
    if (state.busy) return true;
    if (state.view === "review") navigate("pick");
    else if (state.page > 0) navigate("pick", state.page - 1);
    else return false;
    return true;
  }

  function click(action, target) {
    if (!state.loaded || state.busy || state.error) return;
    if (action === "plugins-review" && state.view === "pick") {
      navigate("review");
      return;
    }
    if (action !== "plugins-edit" || state.view !== "review") return;
    const pluginId = target?.dataset.pluginId;
    const index = state.snapshot.plugins.findIndex((plugin) => plugin.id === pluginId);
    if (index < 0) return;
    expanded.add(pluginId);
    navigate("pick", Math.floor(index / pluginsPerPage));
  }

  function footer({ disabled, hasComputerStep }) {
    return renderPluginFooter({
      review: state.view === "review", lastPage: onLastPage(),
      canContinue: state.loaded && !state.error, disabled, hasComputerStep,
    });
  }

  async function load(force = false) {
    if ((!force && state.loaded) || state.busy) return;
    const revision = ++generation;
    const environment = getEnvironmentId();
    state.busy = true;
    state.error = "";
    onChange();
    try {
      const [snapshot] = await Promise.all([
        loadPlugins(),
        sandbox.load(environment, () => isCurrentPluginOperation(revision, environment)),
      ]);
      if (!isCurrentPluginOperation(revision, environment)) return;
      receiveSnapshot(snapshot);
      state.loaded = true;
      if (sandbox.needsConfirmation) state.error = sandboxReloadMessage;
    } catch {
      if (isCurrentPluginOperation(revision, environment))
        state.error = "Could not load plugins. Try again before continuing.";
    } finally {
      if (isCurrentPluginOperation(revision, environment)) {
        state.busy = false;
        onChange();
      }
    }
  }

  async function toggle(target) {
    if (state.busy || sandbox.needsConfirmation) return;
    const sandboxToggle = target.dataset.setupToolSandbox === "enabled";
    const pluginId = target.dataset.runtimePluginToggle;
    const capabilityId = target.dataset.runtimeCapability;
    const plugin = state.snapshot?.plugins?.find(
      (entry) => entry.id === pluginId,
    );
    const capability = capabilityId
      ? plugin?.capabilities?.find((entry) => entry.id === capabilityId)
      : null;
    if (
      !sandboxToggle && (!plugin || (capabilityId && !capability) || pluginBlockReason(plugin, capability))
    )
      return;
    const details = target.closest?.("[data-setup-plugin-tools]");
    if (details?.open) expanded.add(pluginId);
    const enabled = target.checked === true;
    const revision = ++generation;
    const environment = getEnvironmentId();
    focusTarget = { pluginId, capabilityId, sandboxToggle };
    state.busy = true;
    state.error = "";
    state.message = "";
    onChange();
    try {
      const isCurrent = () => isCurrentPluginOperation(revision, environment);
      if (sandboxToggle) {
        await sandbox.save(enabled, environment, isCurrent);
      } else {
        const snapshot = await setPlugin({
          pluginId, enabled, ...(capabilityId ? { capabilityId } : {}),
        });
        if (isCurrent()) receiveSnapshot(snapshot);
      }
      if (!isCurrent()) return;
      state.message =
        "Selection saved. It will take effect when you finish setup.";
    } catch {
      if (isCurrentPluginOperation(revision, environment))
        state.error =
          sandboxToggle
            ? sandboxReloadMessage
            : "Could not save this selection. Your previous selection is still shown. Try again.";
    } finally {
      if (isCurrentPluginOperation(revision, environment)) {
        state.busy = false;
        onChange();
      }
    }
  }

  function markup(nativeMemory = false) {
    const plugins = state.snapshot?.plugins || [];
    const globalBlocked =
      state.snapshot?.selection?.enabled === false ||
      state.snapshot?.selection?.deny?.includes("*");
    return `<div class="runtime-setup-plugins">
      ${globalBlocked ? '<p class="runtime-setup-feedback">An existing global policy blocks plugins. Your saved policy is preserved.</p>' : ""}
      ${state.error ? `<p class="runtime-setup-feedback error" role="alert">${escapeHtml(state.error)}</p><button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="plugins-reload">Reload selection</button>` : state.message ? `<p class="runtime-setup-feedback" role="status">${escapeHtml(state.message)}</p>` : ""}
      ${state.busy ? '<p class="runtime-setup-feedback" role="status">Saving or loading plugin selection…</p>' : ""}
      ${state.view === "review"
        ? renderPluginReview(plugins, { busy: state.busy, nativeMemory, sandbox: sandbox.markup(state.busy) })
        : renderPluginPicker(plugins, state.page, { loaded: state.loaded, busy: state.busy || sandbox.needsConfirmation, nativeMemory, expanded })}
    </div>`;
  }

  function afterPaint({ restoreFocus = true } = {}) {
    host.mount(container.querySelector?.("[data-tool-sandbox-host]"));
    for (const details of container.querySelectorAll?.("[data-setup-plugin-tools]") || []) {
      details.addEventListener("toggle", () => {
        if (!details.isConnected) return;
        if (details.open) expanded.add(details.dataset.setupPluginTools);
        else expanded.delete(details.dataset.setupPluginTools);
      });
    }
    for (const input of container.querySelectorAll?.(
      "[data-runtime-plugin-toggle]",
    ) || []) {
      input.addEventListener("change", () => void toggle(input));
      if (
        restoreFocus &&
        !state.busy &&
        focusTarget?.pluginId === input.dataset.runtimePluginToggle &&
        focusTarget?.capabilityId === input.dataset.runtimeCapability
      )
        input.focus?.({ preventScroll: true });
    }
    for (const input of container.querySelectorAll?.("[data-setup-tool-sandbox]") || []) {
      input.addEventListener("change", () => void toggle(input));
      if (restoreFocus && !state.busy && focusTarget?.sandboxToggle) input.focus?.({ preventScroll: true });
    }
    if (!state.busy) focusTarget = null;
  }

  return { state, reset, load, markup, footer, next, back, click, afterPaint, toggle, hide: () => host.mount(null) };
}
