import { renderViewTabs } from "../view-tabs.js";
import { renderModelPromptCache } from "./prompt-cache.js";
import { renderModelReasoningSummary } from "./reasoning-summary.js";
import { isTokenBudgetModel, renderReasoningBudget, renderReasoningEffort } from "./reasoning-budget.js";
import { renderReasoningModeBudgets } from "./reasoning-mode-budgets.js";
import { configRequiresRawRepair } from "./raw-config-repair.js";
import { escapeAttribute, escapeHtml, textOf } from "../../lib/text-format.js";
import { renderModelProfiles } from "./model-list.js";
import { isConfigObject } from "./config-model.js";
import { renderModelPluginPermissions } from "./model-plugin-permissions.js";
import { modelParameterPresentation, renderModelParameters } from "./model-parameters.js";

function renderModelRegistrationAction(model) {
  if (model.registered === false)
    return '<p class="muted">Not registered in the saved configuration. This file is kept for reference.</p>';
  if (model.registered !== true) return "";
  return `<button type="button" data-config-action="remove-model" data-id="${escapeAttribute(model.id)}">Remove model</button>`;
}

function renderContextWindowField(model, renderConfigInput, parameters) {
  const input = renderConfigInput(model, ["contextWindowTokens"], {
    type: "number", min: "1", step: "1",
  });
  if (!parameters) return `<label><span>Context (tokens)</span>${input}</label>`;
  const source = model.config?.contextWindowTokens === undefined ? "Not configured" : "Saved config";
  return `<div class="config-model-context" role="group" aria-label="Context window">
    <div class="config-model-parameter-header">
      <span>Context (tokens)</span>
      <details class="config-model-parameter-info"><summary aria-label="About Context window">i</summary>
        <div class="config-model-parameter-help"><p>Total context available to the model, including input and output tokens.</p></div>
      </details>
    </div>
    <div class="config-model-context-value">
      <label><span class="sr-only">Context (tokens)</span>${input}</label>
      <span class="config-model-parameter-source">${source}</span>
    </div>
  </div>`;
}

export function createConfigModelRendering({
  modelPluginViewState,
  state,
  calibrationProfileLabel,
  configFileKey,
  configProviderOptions,
  configStepOptions,
  getConfigPathValue,
  renderConfigInput,
  renderConfigTextarea,
  renderExecutionRoute,
  renderFileActions,
  renderSelectOptions,
}) {
  function renderModelList(models, providerDisclosure) {
    return renderModelProfiles(models, state, providerDisclosure);
  }

  function renderCalibrationFormat(file, path) {
    const value = getConfigPathValue(file.config, path);
    if (isConfigObject(value)) {
      return `
        <div class="config-readonly-field" data-config-custom-format>
          <strong>Custom JSON schema</strong>
          <small>Edit in Raw JSON.</small>
        </div>
      `;
    }
    return renderConfigInput(file, path, {
      type: "select",
      values: ["", "json"],
    });
  }

  function renderCalibrationCard(file, stepId, profile) {
    const basePath = ["calibration", stepId];
    const parameters = modelParameterPresentation(state, file, [...basePath, "generation"]);
    const modeBudgets = renderReasoningModeBudgets(file, [...basePath, "generation"], renderConfigInput, { supported: isTokenBudgetModel(file, state.configDashboard, profile) });
    const displayName =
      textOf(profile?.name).trim() || calibrationProfileLabel(stepId);
    const description = textOf(profile?.description).trim();
    const calibrationKey = `${configFileKey(file)}:${stepId}`;
    const expanded = state.expandedCalibrationKeys.has(calibrationKey);
    return `
      <details
        class="config-calibration-card"
        data-calibration-key="${escapeAttribute(calibrationKey)}"
        ${expanded ? "open" : ""}
      >
        <summary class="config-calibration-title">
          <span>
            <strong>${escapeHtml(displayName)}</strong>
            <small>${escapeHtml(description || "No description")}</small>
          </span>
          <code>${escapeHtml(stepId)}</code>
        </summary>
        <div class="config-calibration-body">
          <div class="config-calibration-meta">
            <label class="config-calibration-name-field">
              <span>Name</span>
              ${renderConfigInput(file, [...basePath, "name"])}
            </label>
            <label class="config-calibration-description-field">
              <span>Description</span>
              ${renderConfigTextarea(file, [...basePath, "description"], {
                rows: 2,
              })}
            </label>
          </div>
          <div class="config-field-grid">
            <label><span>Format</span>${renderCalibrationFormat(file, [
              ...basePath,
              "format",
            ])}</label>
            ${parameters ? renderModelParameters(file, [...basePath, "generation"], parameters, { advancedFields: modeBudgets }) : `<label><span>Temperature</span>${renderConfigInput(
              file,
              [...basePath, "generation", "temperature"],
              { type: "number", step: "0.01" },
            )}</label>
            <label><span>Top P</span>${renderConfigInput(
              file,
              [...basePath, "generation", "topP"],
              { type: "number", step: "0.01" },
            )}</label>
            ${renderReasoningBudget(file, [...basePath, "generation"], renderConfigInput, { supported: isTokenBudgetModel(file, state.configDashboard, profile), dashboard: state.configDashboard })}
            ${renderReasoningEffort(file, [...basePath, "generation"], renderConfigInput, state.configDashboard)}`}
            ${!parameters ? modeBudgets : ""}
          </div>
          <button
            class="config-icon-button config-calibration-remove"
            type="button"
            aria-label="Remove ${escapeAttribute(displayName)} calibration"
            data-config-action="delete-path"
            data-kind="${escapeAttribute(file.kind)}"
            data-id="${escapeAttribute(file.id)}"
            data-path="${escapeAttribute(JSON.stringify(basePath))}"
          >Remove profile</button>
        </div>
      </details>
    `;
  }

  function renderModelGeneral(model, parameters) {
    return `
      <div class="config-form-panel">
        <div class="config-field-grid model-basics">
          <label><span>Display name</span>${renderConfigInput(model, ["label"])}</label>
          <label><span>Connection</span>${renderConfigInput(
            model,
            ["provider"],
            { type: "select", values: configProviderOptions() },
          )}</label>
          <label class="config-model-id"><span>Model ID</span>${renderConfigInput(model, ["model"])}</label>
          ${renderContextWindowField(model, renderConfigInput, parameters)}
        </div>
        ${renderExecutionRoute(model)}
      </div>
    `;
  }

  function renderModelDefaults(model, parameters) {
    const dashboard = state.configDashboard;
    const supported = isTokenBudgetModel(model, dashboard);
    const modeBudgets = renderReasoningModeBudgets(model, ["generation"], renderConfigInput, { supported });
    const fields = parameters
      ? renderModelParameters(model, ["generation"], parameters, { advancedFields: modeBudgets })
      : `<label><span>Temperature</span>${renderConfigInput(
          model,
          ["generation", "temperature"],
          { type: "number", step: "0.01" },
        )}</label>
        <label><span>Top P</span>${renderConfigInput(
          model,
          ["generation", "topP"],
          { type: "number", step: "0.01" },
        )}</label>
        ${renderReasoningEffort(model, ["generation"], renderConfigInput, dashboard)}
        ${renderReasoningBudget(model, ["generation"], renderConfigInput, { supported, dashboard })}
        ${modeBudgets}`;
    return `
      <div class="config-form-panel">
        <div class="config-form-panel-title config-model-defaults-title">
          <div class="config-model-defaults-heading">
            <strong>Model defaults</strong>
            ${renderConfigInput(model, ["supportsThinking"], {
              type: "boolean",
              label: "Supports reasoning controls",
            })}
          </div>
          <span>Unchecked uses the provider’s default reasoning; it does not disable thinking. When supported, the request mode and reasoning settings choose the effort.</span>
        </div>
        <div class="config-field-grid config-model-generation">
          ${fields}
          ${renderModelReasoningSummary(model, dashboard)}
        </div>
        ${renderModelPromptCache(model, dashboard)}
      </div>
    `;
  }

  function renderCalibrationSection(model) {
    const calibration = isConfigObject(model.config?.calibration)
      ? model.config.calibration
      : {};
    const calibrationCards = Object.entries(calibration)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([stepId, profile]) => renderCalibrationCard(model, stepId, profile))
      .join("");
    const count = Object.keys(calibration).length;
    const availableCalibrationProfiles = configStepOptions().filter(
      (step) => !Object.prototype.hasOwnProperty.call(calibration, step),
    );
    return `
      <section>
        <h4 class="model-settings-heading">
          Invocation calibration
          <small>${count} ${count === 1 ? "profile" : "profiles"}</small>
        </h4>
        <div class="config-calibration-section-body">
          <div class="config-add-row compact">
            <label>
              <span>Add profile</span>
              <select data-new-calibration-key>
                <option value="">Choose invocation profile</option>
                ${renderSelectOptions(availableCalibrationProfiles)}
              </select>
            </label>
            <button
              type="button"
              data-config-action="add-calibration"
              data-kind="model"
              data-id="${escapeAttribute(model.id)}"
              ${availableCalibrationProfiles.length ? "" : "disabled"}
            >Add</button>
          </div>
          <div class="config-calibration-grid">
            ${
              calibrationCards ||
              '<div class="empty-state compact">No calibration entries</div>'
            }
          </div>
        </div>
      </section>
    `;
  }

  function renderSelectedModelEditor(models) {
    const model =
      models.find((item) => item.id === state.selectedConfigModelId) ||
      models[0];
    if (!model) {
      return '<div class="empty-state compact">No model configs found</div>';
    }
    state.selectedConfigModelId = model.id;
    if (
      configRequiresRawRepair(
        model,
        state.appliedJsonRepairKeys.has(configFileKey(model)),
      )
    )
      return `${renderModelRegistrationAction(model)}<p class="error-text">Repair this linked file in the configuration repair section before editing model settings.</p>`;
    const parameters = modelParameterPresentation(state, model, ["generation"]);
    const tools = renderModelPluginPermissions(model, state.modelPluginCatalog, modelPluginViewState);
    const items = [
      { id: "general", label: "General", content: renderModelGeneral(model, parameters) },
      { id: "parameters", label: "Parameters", content: renderModelDefaults(model, parameters) },
    ];
    if (tools) items.push({ id: "tools", label: "Tools", content: tools });
    items.push({ id: "calibration", label: "Calibration", content: renderCalibrationSection(model) });
    return `
      <section class="config-section config-model-editor">
        <div class="config-section-header">
          <div class="config-file-meta">
            <h3>${escapeHtml(model.config?.label || model.id)}</h3>
            <p>${escapeHtml(
              `${model.config?.provider || "provider"} · ${
                model.config?.model || model.id
              }`,
            )}</p>
            <code>${escapeHtml(model.path)}</code>
          </div>
          <div class="config-file-actions">
            ${renderFileActions(model)}
            ${renderModelRegistrationAction(model)}
          </div>
        </div>
        ${renderViewTabs({ id: "model-editor", label: "Model settings", items })}
      </section>
    `;
  }

  return { renderModelList, renderSelectedModelEditor };
}
