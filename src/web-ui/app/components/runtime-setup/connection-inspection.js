import { discoversProviderModels, usesProviderApiKey } from "../../lib/model-provider-traits.js";
import { renderModelChoices, syncModelChoices } from "./model-choices.js";
import { canEditSetupConnection } from "./connection-state.js";
import { escapeHtml } from "../../lib/text-format.js";

export function renderConnectionInspection(state) {
  return `<div class="runtime-setup-field"><button type="button" class="runtime-setup-secondary" data-runtime-setup-action="inspect-model-connection" data-model-action="inspect-model-connection" ${state.checkingConnection ? "disabled" : ""}>${state.checkingConnection ? "Checking…" : inspectionLabel(state)}</button>
    <small role="status" data-connection-inspection-message>${escapeHtml(state.connectionInspectionMessage || "Reads server health and model IDs only. Does not generate a response or save settings.")}</small></div><div data-chat-catalog>${renderCatalog(state)}</div>`;
}

function renderCatalog(state) {
  if (usesProviderApiKey(inspectionProvider(state))) return "";
  return renderModelChoices({ models: state.connectionModels, selected: state.model ?? state.modelId,
    field: "chat-choice", label: "Models reported by the server", disabled: !canEditSetupConnection(state) });
}

function clearServerSelection(container, state, pickedModel) {
  const secret = container.querySelector('[data-runtime-setup-field="api-key"]');
  if (secret) secret.value = "";
  const model = container.querySelector('[data-runtime-setup-field="model-id"]');
  if (!pickedModel || model?.value !== pickedModel) return;
  model.value = "";
  state[state.choice === undefined ? "modelId" : "model"] = "";
  const profile = container.querySelector('[data-runtime-setup-field="profile-id"]');
  if (profile && !state.profileEdited) profile.value = state.profileId = "";
}

function inspectionProvider(state) {
  const savedId = state.choice?.startsWith("existing:") ? state.choice.slice(9) : "";
  const saved = state.providers?.find((provider) => provider.id === savedId);
  return state.providerType || saved?.type || state.choice?.replace("new:", "") || state.provider;
}

function inspectionLabel(state) {
  return discoversProviderModels(inspectionProvider(state)) ? "Discover models" : "Check connection";
}

function showHostedModelSuggestions(container, models) {
  const input = container.querySelector('[data-runtime-setup-field="model-id"]');
  if (!input) return;
  let choices = container.querySelector("[data-connection-models]");
  if (!choices) {
    choices = container.ownerDocument.createElement("datalist");
    choices.setAttribute("id", `${input.getAttribute("aria-describedby")?.split(" ")[0] || "runtimeModel"}-installed`);
    choices.setAttribute("data-connection-models", "true");
    input.parentElement.append(choices);
  }
  input.setAttribute("list", choices.getAttribute("id"));
  choices.replaceChildren();
  for (const model of models) {
    const option = container.ownerDocument.createElement("option");
    option.value = model;
    choices.append(option);
  }
}

/** Metadata inspection has no authority to infer model capabilities or alter saved setup. */
export function createConnectionInspection({ state, container, inspectConnection, getEnvironmentId = () => "" }) {
  let generation = 0;
  let pickedModel = "";
  function inputField(target) {
    const field = target.dataset.runtimeSetupField;
    if (field === "model-id") pickedModel = "";
    if (field === "api-key") reset({ preservePick: true });
    if (field === "ollama-base-url" || field === "llamacpp-base-url") {
      clearServerSelection(container, state, pickedModel);
      reset();
    }
    if (field !== "chat-choice") return target;
    if (!target.checked || !state.connectionModels?.includes(target.value)) return null;
    const input = container.querySelector('[data-runtime-setup-field="model-id"]');
    if (!input || input.readOnly || input.disabled) return null;
    pickedModel = target.value;
    input.value = pickedModel;
    return input;
  }
  state.connectionModels = null;
  const identity = () => JSON.stringify([getEnvironmentId(), state.choice || state.provider, state.baseUrl]);
  function updateInspectionFeedback() {
    const button = container.querySelector('[data-runtime-setup-action="inspect-model-connection"]');
    if (button) {
      button.disabled = state.checkingConnection === true;
      button.textContent = state.checkingConnection ? "Checking…" : inspectionLabel(state);
    }
    const message = container.querySelector("[data-connection-inspection-message]");
    if (message) message.textContent = state.connectionInspectionMessage;
  }
  function refreshModelWarning() {
    const installedModels = state.connectionModels;
    if (!installedModels) return;
    const model = String(state.model ?? state.modelId ?? "").trim();
    syncModelChoices(container, "chat-choice", model);
    state.connectionInspectionMessage = usesProviderApiKey(inspectionProvider(state))
      ? hostedCatalogMessage(installedModels, model)
      : localCatalogMessage(installedModels, model, inspectionProvider(state));
    updateInspectionFeedback();
  }
  function clearInstalledModels() {
    state.connectionModels = null;
    container.querySelector("[data-chat-catalog]")?.replaceChildren();
    container.querySelector("[data-connection-models]")?.remove();
    container.querySelector('[data-runtime-setup-field="model-id"]')?.removeAttribute("list");
  }
  function reset({ preservePick = false } = {}) {
    if (!preservePick) pickedModel = "";
    generation += 1;
    state.checkingConnection = false;
    state.connectionInspectionMessage = "";
    clearInstalledModels();
    updateInspectionFeedback();
  }
  async function check(onCatalogSettled) {
    if (!inspectConnection || state.checkingConnection) return;
    const current = ++generation;
    const target = identity();
    const savedId = state.choice?.startsWith("existing:") ? state.choice.slice(9) : undefined;
    const input = savedId
      ? { providerId: savedId }
      : { provider: inspectionProvider(state), baseUrl: state.baseUrl };
    const apiKey = container.querySelector('[data-runtime-setup-field="api-key"]')?.value?.trim() || "";
    if (apiKey) input.apiKey = apiKey;
    state.checkingConnection = true;
    clearInstalledModels();
    state.connectionInspectionMessage = "";
    updateInspectionFeedback();
    try {
      const payload = await inspectConnection(input);
      if (current !== generation || target !== identity()) return;
      const models = payload?.connection?.models || [];
      state.connectionModels = models;
      // Native suggestions emit the same input event as typing. Local picks must stay tied to their server.
      if (usesProviderApiKey(inspectionProvider(state))) showHostedModelSuggestions(container, models);
      const catalog = container.querySelector("[data-chat-catalog]");
      if (catalog) catalog.innerHTML = renderCatalog(state);
      refreshModelWarning();
    } catch (error) {
      if (current !== generation || target !== identity()) return;
      state.connectionInspectionMessage = failedInspection(inspectionProvider(state), error);
    } finally {
      delete input.apiKey;
      if (current === generation) {
        state.checkingConnection = false;
        updateInspectionFeedback();
      }
    }
    // Superseded inspections return above. Only a current result or failure can invalidate a pick.
    onCatalogSettled?.();
  }
  return { check, reset, inputField, refreshModelWarning, getModels: () => state.connectionModels || [] };
}


function failedInspection(provider, error) {
  if (error?.payload?.error === "invalid_connection_address")
    return "Use an HTTP or HTTPS address without a path or credentials.";
  if (error?.payload?.error === "connection_credential_required")
    return "Enter the API key for this connection and try again.";
  if (usesProviderApiKey(provider))
    return "Could not list models. Check the API key, then try again. You can still save settings.";
  if (provider === "ollama")
    return "ABot could not reach Ollama. Check that Ollama is running and the address works from the computer running ABot. In WSL or Docker, localhost may point to a different environment.";
  return "Connection check failed. Check that llama-server is running and reachable from ABot, then verify the API key if required.";
}

function localCatalogMessage(models, model, provider) {
  if (!models.length) return "Server reachable. No models reported. Check the server or enter the model ID manually.";
  if (provider === "llamacpp") {
    if (model && !models.includes(model)) return "This ID was not listed by llama.cpp. Check the model name before saving.";
    return "Server reachable. Choose a model below. Chat and thinking support have not been tested.";
  }
  const listed = models.some((name) => modelWithDefaultTag(name) === modelWithDefaultTag(model));
  if (model && !listed)
    return "Model '" + model + "' was not found in the discovered Ollama models. Check its name or install it with ollama pull " + model + ". You can still save settings.";
  return "Ollama is reachable. Choose a model below. Chat and thinking support have not been tested.";
}

function hostedCatalogMessage(models, model) {
  const catalog = "Available models: " + (models.join(", ") || "none reported") + ".";
  if (model && !models.includes(model))
    return "Model '" + model + "' is not among the models this API key can use. " + catalog;
  return "API key accepted. " + catalog;
}

function modelWithDefaultTag(model) {
  const name = model.slice(model.lastIndexOf("/") + 1);
  return name.includes(":") ? model : model + ":latest";
}
