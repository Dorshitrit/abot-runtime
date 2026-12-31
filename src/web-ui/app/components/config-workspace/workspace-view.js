import { createSandboxHostControl } from "../tool-sandbox-host.js";
import {
  createPluginSandboxDialog,
  renderPluginSandboxDialog,
  syncPluginSandboxTrigger,
} from "./plugin-sandbox-dialog.js";
import {
  configRepairGuidance,
  configRequiresRawRepair,
} from "./raw-config-repair.js";
import { captureViewTabs, mountViewTabs } from "../view-tabs.js";
import { captureModelList, mountModelList } from "./model-list.js";
import { renderModelSetupEntry, syncEmbeddingUsage } from "./model-setup-entry.js";
import { textOf } from "../../lib/text-format.js";
import { CONFIG_CATEGORIES } from "./config-model.js";
import { modelSummary } from "./model-summary.js";
import { renderConfigurationSummary, syncConfigurationSummary } from "./summary-rendering.js";

export function createConfigWorkspaceView({
  embeddingUsage,
  modelPluginViewState,
  toolSandboxClient,
  onNavigationChange = () => {},
  onModelEditorOpen = () => {},
  state,
  dom,
  eventTarget,
  pluginManagement,
  getOperationsSummary = () => ({ label: "System summary", items: [{ label: "System", value: "Not loaded" }] }),
  configFileEntries,
  configFileKey,
  dashboardIsBusy,
  ensureRawSelection,
  fileStatusText,
  hasPendingFileChanges,
  hasRawDraftChanges,
  isFileDirty,
  rawDraftFor,
  renderCategoryPanel,
  renderConfigMap,
  renderFileActions,
  renderModelList,
  renderSelectedModelEditor,
  renderStepsEditor,
  selectedRawConfigFile,
}) {
  const host = createSandboxHostControl(toolSandboxClient, undefined, {showAutoUpdate: true});
  const sandbox = createPluginSandboxDialog(dom.configDashboard);
  let sandboxFocusIsCurrent;
  let modelsActive = false;
  let renderedDashboard;
  let previewQueued = false;
  const operationsSection = dom.configDashboard.parentElement?.querySelector?.(
    "#configOperationsSection",
  );

  function mountOperationsSection() {
    if (!operationsSection) return;
    const panel = dom.configDashboard.querySelector("#configOperationsPanel");
    if (!panel) return;
    panel.appendChild(operationsSection);
    operationsSection.hidden = false;
  }

  function selectedConfigModelIsAvailable(models) {
    return (
      Boolean(state.selectedConfigModelId) &&
      models.some((model) => model.id === state.selectedConfigModelId)
    );
  }

  // A route can activate Models and select a different profile in the same turn.
  function previewOpenedModel() {
    if (!modelsActive || !renderedDashboard || previewQueued) return;
    previewQueued = true;
    queueMicrotask(() => {
      previewQueued = false;
      if (modelsActive && renderedDashboard === state.configDashboard) onModelEditorOpen();
    });
  }

  function requestRunnerUsesSparseOverrides(requestRunner) {
    return requestRunner?.config?.schemaVersion === 2;
  }

  function requestPipelineContent(requestRunner) {
    if (!requestRunner) {
      return '<div class="empty-state compact">No request runner config found</div>';
    }
    if (
      configRequiresRawRepair(
        requestRunner,
        state.appliedJsonRepairKeys.has(configFileKey(requestRunner)),
      )
    )
      return '<p class="error-text">Repair this linked configuration file before editing pipeline settings.</p>';
    return renderStepsEditor(
      requestRunner,
      "Request pipeline",
      ["models", "defaults", "steps"],
      {
        sparseOverrides: requestRunnerUsesSparseOverrides(requestRunner),
      },
    );
  }

  function shouldSynchronizeRawEditor(editor, options) {
    if (!editor) return false;
    if (!options.syncRawEditor) return false;
    return editor !== eventTarget.document?.activeElement;
  }

  function renderUnavailableDashboard() {
    const unavailable =
      '<div class="empty-state">No config dashboard data</div>';
    dom.configDashboard.innerHTML =
      renderConfigurationSummary(currentSummary()) +
      '<div class="config-category-panels">' +
      CONFIG_CATEGORIES.map((category) =>
        renderCategoryPanel(
          category,
          category === "operations" ? "" : unavailable,
        ),
      ).join("") +
      "</div>";
    mountOperationsSection();
    host.mount(null);
  }

  function unavailableDashboardNeedsShell() {
    const filesUnavailable = !state.configDashboard?.files;
    const operationsPanelMissing = !dom.configDashboard.querySelector(
      "#configOperationsPanel",
    );
    return filesUnavailable && operationsPanelMissing;
  }

  function shouldLockConfigPanel(panel, busy) {
    return busy && panel.dataset.configCategoryPanel !== "operations";
  }

  function syncDashboardInteractivity() {
    if (unavailableDashboardNeedsShell()) renderUnavailableDashboard();
    const busy = dashboardIsBusy();
    dom.configDashboard.inert = false;
    for (const panel of dom.configDashboard.querySelectorAll(
      ".config-category-panel",
    )) {
      panel.inert = shouldLockConfigPanel(panel, busy);
    }
    dom.configDashboard.setAttribute("aria-busy", busy ? "true" : "false");
    const sandboxFields = dom.configDashboard.querySelector("[data-tool-sandbox-settings]");
    if (sandboxFields) sandboxFields.disabled = busy || state.savingKeys.has(configFileKey(state.configDashboard.files.runtime));
    settleSandboxFocus();
    dom.refreshConfigButton.disabled = busy;
    syncEmbeddingUsage(dom.configDashboard, embeddingUsage);
    syncDashboardSummary();
  }

  function mountSandboxSettings() {
    const panel = state.activeCategory === "plugins" && dom.configDashboard.querySelector("#configPluginsPanel");
    if (!panel) sandbox.close();
    host.mount(panel ? panel.querySelector?.("[data-tool-sandbox-host]") : null);
  }

  function settleSandboxFocus() {
    if (!sandboxFocusIsCurrent) return;
    if (!sandboxFocusIsCurrent() || state.activeCategory !== "plugins") {
      sandboxFocusIsCurrent = undefined;
      return;
    }
    const fields = dom.configDashboard.querySelector("[data-tool-sandbox-settings]");
    const input = fields?.querySelector("#configToolSandbox");
    if (dashboardIsBusy() || fields?.disabled || !input) return;
    sandboxFocusIsCurrent = undefined;
    sandbox.open();
    input.focus({ preventScroll: true });
    fields.scrollIntoView({ block: "nearest" });
  }

  function canRestoreSandbox(dashboard) {
    if (state.activeCategory !== "plugins") return false;
    if (dashboard !== renderedDashboard) return false;
    return sandbox.isOpen();
  }

  function renderConfigDashboard({ revealProvider } = {}) {
    modelPluginViewState?.capture();
    const dashboard = state.configDashboard;
    if (!dashboard?.files) {
      renderUnavailableDashboard();
      return;
    }
    const restoreSandbox = canRestoreSandbox(dashboard);
    const runtime = dashboard.files.runtime;
    const models = Array.isArray(dashboard.files.models)
      ? dashboard.files.models
      : [];
    if (!selectedConfigModelIsAvailable(models)) {
      state.selectedConfigModelId = models[0]?.id || "";
    }
    const tabs = revealProvider === undefined ? captureViewTabs(dom.configDashboard) : new Map();
    const list = captureModelList(dom.configDashboard);
    if (revealProvider !== undefined) list.disclosure.set(revealProvider, true);
    ensureRawSelection();
    const repairNeeded = configFileEntries().some((file) =>
      configRequiresRawRepair(
        file,
        state.appliedJsonRepairKeys.has(configFileKey(file)),
      ),
    );
    dom.configDashboard.innerHTML = `
      ${renderConfigurationSummary(currentSummary())}
      ${
        repairNeeded
          ? `<section class="config-category-panel" aria-label="Repair configuration file">${renderConfigMap()}</section>`
          : ""
      }
      <div class="config-category-panels">
        ${renderCategoryPanel(
          "models",
          `<section class="config-section models-section">
            ${renderModelSetupEntry(runtime, models, `
              <div class="config-model-layout">
                ${renderModelList(models, list.disclosure)}
                ${renderSelectedModelEditor(models)}
              </div>`)}
          </section>`,
        )}
        ${renderCategoryPanel("plugins", renderPluginSandboxDialog(runtime, renderFileActions) + "<div data-plugin-management></div>")}
        ${renderCategoryPanel("operations", "")}
      </div>
    `;
    mountViewTabs(dom.configDashboard, tabs);
    mountModelList(dom.configDashboard, revealProvider === undefined ? list : {});
    mountOperationsSection();
    mountSandboxSettings();
    pluginManagement?.mount(
      dom.configDashboard.querySelector("[data-plugin-management]"),
    );
    sandbox.mount(restoreSandbox);
    syncDirtyPresentation({ syncRawEditor: true });
    syncDashboardInteractivity();
    modelPluginViewState?.restore();
    if (dashboard !== renderedDashboard) {
      renderedDashboard = dashboard;
      previewOpenedModel();
    }
  }

  function syncActiveCategory() {
    for (const panel of dom.configDashboard.querySelectorAll(
      "[data-config-category-panel]",
    )) {
      const active = panel.dataset.configCategoryPanel === state.activeCategory;
      panel.classList.toggle("active", active);
      panel.hidden = !active;
    }
  }

  function activateCategory(category) {
    if (!CONFIG_CATEGORIES.includes(category)) return;
    state.activeCategory = category;
    modelsActive = category === "models";
    syncActiveCategory();
    mountSandboxSettings();
    syncDashboardSummary();
    previewOpenedModel();
    onNavigationChange();
  }

  function selectModel(profileId) {
    const models = state.configDashboard?.files?.models || [];
    const model = models.find((item) => item.id === profileId);
    if (!model) return false;
    state.selectedConfigModelId = profileId;
    state.activeCategory = "models";
    modelsActive = true;
    renderConfigDashboard({ revealProvider: textOf(model.config?.provider) });
    previewOpenedModel();
    onNavigationChange();
    return true;
  }

  function focusSelectedModel() {
    const buttons = Array.from(
      dom.configDashboard.querySelectorAll("[data-model-id]"),
    );
    const selected = buttons.find(
      (button) => button.dataset.modelId === state.selectedConfigModelId,
    );
    selected?.focus?.({ preventScroll: true });
    selected?.scrollIntoView?.({ block: "nearest" });
  }

  function syncFileControls() {
    for (const file of configFileEntries()) {
      const key = configFileKey(file);
      const pending = hasPendingFileChanges(file);
      const dirty = isFileDirty(file);
      const saving = state.savingKeys.has(key);
      for (const status of dom.configDashboard.querySelectorAll(
        "[data-config-file-status]",
      )) {
        if (status.dataset.configFileStatus !== key) continue;
        status.textContent = fileStatusText(file);
        status.classList.toggle("dirty", pending);
      }
      for (const button of dom.configDashboard.querySelectorAll(
        '[data-config-action="reset-file"]',
      )) {
        if (
          button.dataset.kind === file.kind &&
          button.dataset.id === file.id
        ) {
          button.disabled = !pending || saving;
        }
      }
      for (const button of dom.configDashboard.querySelectorAll(
        '[data-config-action="save-file"]',
      )) {
        if (
          button.dataset.kind === file.kind &&
          button.dataset.id === file.id
        ) {
          button.disabled = !dirty || saving;
        }
      }
    }
  }

  function currentSummary() {
    if (state.activeCategory === "plugins") {
      return pluginManagement?.summary?.() ?? {
        label: "Plugins summary", items: [{ label: "Plugins", value: "Not loaded" }],
      };
    }
    if (state.activeCategory === "operations") return getOperationsSummary();
    return modelSummary(state, hasPendingFileChanges);
  }

  function syncDashboardSummary() {
    syncConfigurationSummary(dom.configDashboard, currentSummary());
  }

  function syncRawControls(options = {}) {
    const select = dom.configDashboard.querySelector("#configRawFileSelect");
    const editor = dom.configDashboard.querySelector("#configRawEditor");
    const applyButton = dom.configDashboard.querySelector(
      "#configApplyRawButton",
    );
    const saveButton = dom.configDashboard.querySelector(
      "#configSaveRawButton",
    );
    const status = dom.configDashboard.querySelector(".config-raw-status");
    const file = selectedRawConfigFile();
    if (!file) return;
    const guidance = dom.configDashboard.querySelector(
      "#configRawRepairGuidance",
    );
    if (guidance) {
      guidance.textContent = configRepairGuidance(file);
      guidance.hidden = !guidance.textContent;
    }
    if (select) select.value = state.selectedRawConfigKey;
    if (shouldSynchronizeRawEditor(editor, options)) {
      editor.value = rawDraftFor(file);
    }
    const rawDirty = hasRawDraftChanges(file);
    const fileDirty = isFileDirty(file);
    const pending = rawDirty || fileDirty;
    const saving = state.savingKeys.has(configFileKey(file));
    if (applyButton) applyButton.disabled = !rawDirty || saving;
    if (saveButton) saveButton.disabled = !pending || saving;
    if (status) {
      status.textContent = rawDirty
        ? "Draft not applied"
        : fileStatusText(file);
      status.classList.toggle("dirty", pending);
    }
  }

  function syncDirtyPresentation(options = {}) {
    syncFileControls();
    const sandboxDraft = dom.configDashboard.querySelector("[data-sandbox-draft]");
    if (sandboxDraft) {
      const file = state.configDashboard.files.runtime;
      const key = configFileKey(file);
      sandboxDraft.hidden = !hasPendingFileChanges(file) && !state.savingKeys.has(key) && !state.savedKeys.has(key);
      syncPluginSandboxTrigger(dom.configDashboard);
    }
    syncDashboardSummary();
    syncRawControls(options);
  }

  function setWorkspaceStatus(message, tone = "") {
    dom.configStatus.textContent = textOf(message);
    sandbox.showError(tone === "error-text" ? dom.configStatus.textContent : "");
    dom.configStatus.className = `config-workspace-status ${tone}`.trim();
  }

  return {
    activateCategory,
    leaveWorkspace() { modelsActive = false; sandbox.close(); host.mount(null); },
    focusSandboxSettings(isCurrent) {
      sandboxFocusIsCurrent = isCurrent;
      settleSandboxFocus();
    },
    selectModel,
    focusSelectedModel,
    renderConfigDashboard,
    setWorkspaceStatus,
    syncDashboardInteractivity,
    syncEmbeddingUsage: () => syncEmbeddingUsage(dom.configDashboard, embeddingUsage),
    syncDashboardSummary,
    syncDirtyPresentation,
  };
}
