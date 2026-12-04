import { cleanupModelPromptCache } from "./prompt-cache.js";
import { activateEditedReasoningBudget, syncActivatedReasoningBudget } from "./reasoning-budget-edit.js";
import { shouldRefreshReasoningBudgetFields } from "./reasoning-budget.js";
import { rememberCalibrationDisclosure } from "./calibration-disclosure.js";
import { textOf } from "../../lib/text-format.js";
import { resolveModelExecutionRoute } from "./config-model.js";
import { configuredProviderConnections } from "./provider-connections.js";
import {
  setModelPluginEnabled,
  setModelCapabilityEnabled,
} from "./model-plugin-selection.js";

export function createConfigWorkspaceEvents({
  parameterEdits,
  invalidateParameterPreview = () => {},
  refreshParameterPreview = () => {},
  modelPluginViewState,
  state,
  dom,
  eventTarget,
  onAddModel,
  onChatgptAccounts,
  onProviderAction,
  onRemoveModel,
  applyRawDraft,
  changeRawFile,
  configFileKey,
  confirmDiscardChanges,
  dashboardIsBusy,
  deleteConfigPathValue,
  findConfigFile,
  hasUnsavedChanges,
  loadRuntimeConfig,
  mutateConfigFile,
  parseConfigInputValue,
  parseConfigPath,
  pruneEmptyExecutionConfig,
  renderConfigDashboard,
  resetConfigFile,
  saveConfigFile,
  saveRawDraft,
  selectedRawConfigFile,
  setConfigPathValue,
  setWorkspaceStatus,
  syncDirtyPresentation,
}) {
  function configFieldUsesChangeEvent(element) {
    return element.matches("select, input[type=checkbox]");
  }

  function applyConfigFieldValue(config, element, path, value) {
    if (value !== undefined && value !== "") {
      setConfigPathValue(config, path, value);
      return;
    }
    deleteConfigPathValue(config, path);
    if (element.dataset.valueType !== "execution-policy") return;
    pruneEmptyExecutionConfig(config);
  }

  function syncExecutionRouteDescription(select) {
    if (select.dataset.valueType !== "execution-policy") return;
    const route = resolveModelExecutionRoute(select.value);
    const container = select.closest("[data-config-execution-route]");
    const label = container?.querySelector(
      "[data-config-execution-route-label]",
    );
    const description = container?.querySelector(
      "[data-config-execution-route-copy]",
    );
    if (label) label.textContent = route.label;
    if (description) description.textContent = route.description;
  }

  function shouldRefreshPluginAvailability(element) {
    return element.dataset.kind === "model" && element.dataset.valueType === "execution-policy";
  }

  function handleFieldMutation(element, { commit = true } = {}) {
    if (element.validity?.badInput) return;
    const action = element.dataset.configAction;
    const path = parseConfigPath(element.dataset.path);
    const file = findConfigFile(element.dataset.kind, element.dataset.id);
    if (!file) return;
    const value =
      action === "step-value"
        ? element.value
        : parseConfigInputValue(element, file, path);
    let activatedGeneration;
    mutateConfigFile(element.dataset.kind, element.dataset.id, (config) => {
      applyConfigFieldValue(config, element, path, value);
      cleanupModelPromptCache(file, state.configDashboard, path);
      activatedGeneration = activateEditedReasoningBudget(
        file, state.configDashboard, path, value, setConfigPathValue,
      );
    });
    if (activatedGeneration)
      syncActivatedReasoningBudget(dom.configDashboard, file, state.configDashboard, activatedGeneration);
    if (commit) void refreshParameterPreview();
    syncExecutionRouteDescription(element);
    if (!commit) return;
    if (shouldRefreshPluginAvailability(element)) {
      renderConfigDashboard();
      return;
    }
    if (shouldRefreshReasoningBudgetFields(file, path, element.dataset.valueType)) renderConfigDashboard();
  }

  function handleDashboardInput(event) {
    if (dashboardIsBusy()) return;
    const element = event.target?.closest?.("[data-config-action]");
    if (!element) return;
    if (configFieldUsesChangeEvent(element)) return;
    invalidateParameterPreview();
    if (parameterEdits?.handle(element, { commit: false })) return;
    if (element.dataset.configAction !== "field") return;
    handleFieldMutation(element, { commit: false });
  }

  function handleDashboardChange(event) {
    if (dashboardIsBusy()) return;
    const element = event.target;
    if (element?.id === "configRawFileSelect") {
      return changeRawFile(element.value, element);
    }
    const actionElement = element?.closest?.("[data-config-action]");
    if (!actionElement) return;
    if (parameterEdits?.handle(actionElement)) return;
    const action = actionElement.dataset.configAction;
    if (action === "model-plugin-enabled") {
      mutateConfigFile(
        "model",
        actionElement.dataset.id,
        (config) =>
          setModelPluginEnabled(
            config,
            state.modelPluginCatalog?.plugins || [],
            actionElement.dataset.pluginId,
            actionElement.checked,
          ),
        { rerender: true },
      );
      return;
    }
    if (action === "model-plugin-capability-enabled") {
      mutateConfigFile(
        "model",
        actionElement.dataset.id,
        (config) =>
          setModelCapabilityEnabled(
            config,
            state.modelPluginCatalog?.plugins || [],
            actionElement.dataset.pluginId,
            actionElement.dataset.capabilityId,
            actionElement.checked,
          ),
        { rerender: true },
      );
      return;
    }
    if (action === "step-value") {
      handleFieldMutation(actionElement);
      return;
    }
    if (action === "field") {
      handleFieldMutation(actionElement);
    }
  }

  function handleDashboardToggle(event) {
    const details = event.target;
    if (details?.id === "configRawPanel") {
      state.rawPanelOpen = details.open;
      return;
    }
    modelPluginViewState?.remember(details);
    rememberCalibrationDisclosure(state, details);
  }

  function stepMappingIsComplete(step, profile) {
    return Boolean(step && profile);
  }

  function handleAddStepAction(element, kind, id) {
    const row = element.closest(".config-add-row");
    const step = textOf(
      row?.querySelector("[data-new-step-key]")?.value,
    ).trim();
    const profile = textOf(
      row?.querySelector("[data-new-step-value]")?.value,
    ).trim();
    if (!stepMappingIsComplete(step, profile)) return;
    const path = parseConfigPath(element.dataset.path);
    mutateConfigFile(
      kind,
      id,
      (config) => setConfigPathValue(config, [...path, step], profile),
      { rerender: true },
    );
  }

  function handleAddCalibrationAction(element, kind, id) {
    const row = element.closest(".config-add-row");
    const step = textOf(
      row?.querySelector("[data-new-calibration-key]")?.value,
    ).trim();
    if (!step) return;
    const file = findConfigFile(kind, id);
    if (!file) return;
    state.expandedCalibrationKeys.add(`${configFileKey(file)}:${step}`);
    mutateConfigFile(
      kind,
      id,
      (config) =>
        setConfigPathValue(config, ["calibration", step], {
          generation: {},
          context: {},
        }),
      { rerender: true },
    );
  }

  function handleRemoveModelAction(id) {
    const file = findConfigFile("model", id);
    if (file?.registered !== true) return;
    onRemoveModel?.({
      profileId: file.id,
      label: file.config?.label || file.id,
      expectedRevision: state.configDashboard?.files?.runtime?.revision,
    });
  }

  function handleDashboardClick(event) {
    const element = event.target?.closest?.("[data-config-action]");
    if (!element) return;
    const action = element.dataset.configAction;
    const kind = element.dataset.kind;
    const id = element.dataset.id;
    if (dashboardIsBusy()) return;
    if (action === "model-parameters-recommended") { parameterEdits?.handle(element); return; }
    if (action === "edit-provider" || action === "delete-provider") {
      const files = state.configDashboard?.files;
      const connection = configuredProviderConnections(files?.runtime, files?.models || [])
        .find(({ id }) => id === element.dataset.providerId);
      if (connection) void onProviderAction?.(action, connection);
      return;
    }
    if (action === "chatgpt-accounts") { onChatgptAccounts?.(element.dataset.accountRef || ""); return; }
    if (action === "add-model") {
      onAddModel?.({ providerId: element.dataset.providerId || undefined });
      return;
    }
    if (action === "remove-model") {
      handleRemoveModelAction(id);
      return;
    }
    if (action === "select-model") {
      state.selectedConfigModelId = element.dataset.modelId || "";
      renderConfigDashboard();
      void refreshParameterPreview();
      return;
    }
    if (action === "save-file") {
      void saveConfigFile(kind, id).catch((error) => {
        setWorkspaceStatus(error instanceof Error ? error.message : "Could not save configuration.", "error-text");
      });
      return;
    }
    if (action === "reset-file") {
      resetConfigFile(kind, id);
      void refreshParameterPreview();
      return;
    }
    if (action === "apply-raw") {
      applyRawDraft();
      void refreshParameterPreview();
      return;
    }
    if (action === "save-raw") {
      void saveRawDraft().catch(() => {});
      return;
    }
    if (action === "delete-path") {
      const path = parseConfigPath(element.dataset.path);
      mutateConfigFile(
        kind,
        id,
        (config) => deleteConfigPathValue(config, path),
        { rerender: true },
      );
      void refreshParameterPreview();
      return;
    }
    if (action === "add-step") {
      handleAddStepAction(element, kind, id);
      return;
    }
    if (action === "add-calibration") {
      handleAddCalibrationAction(element, kind, id);
      void refreshParameterPreview();
    }
  }

  function handleRawEditorInput(event) {
    if (event.target?.id !== "configRawEditor") return;
    const file = selectedRawConfigFile();
    if (!file) return;
    state.rawDraftsByKey.set(configFileKey(file), event.target.value);
    state.savedKeys.delete(configFileKey(file));
    setWorkspaceStatus("");
    syncDirtyPresentation();
  }

  function handleBeforeUnload(event) {
    if (!hasUnsavedChanges()) return;
    event.preventDefault();
    event.returnValue = "";
  }

  function bind() {
    if (state.bound) return;
    state.bound = true;
    dom.refreshConfigButton.addEventListener("click", async () => {
      if (dashboardIsBusy()) return;
      if (!await confirmDiscardChanges("refresh configuration")) return;
      void loadRuntimeConfig({ protectUnsaved: false });
    });
    dom.configDashboard.addEventListener("click", handleDashboardClick);
    dom.configDashboard.addEventListener("input", handleDashboardInput);
    dom.configDashboard.addEventListener("input", handleRawEditorInput);
    dom.configDashboard.addEventListener("change", handleDashboardChange);
    dom.configDashboard.addEventListener("toggle", handleDashboardToggle, true);
    eventTarget.addEventListener?.("beforeunload", handleBeforeUnload);
  }

  return { bind };
}
