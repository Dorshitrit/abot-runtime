import { setupPromptCacheState, updateSetupPromptCacheField } from "./prompt-cache-fields.js";
import { hasSetupReasoningSummaryChanges, setupReasoningSummaryState, updateSetupReasoningSummaryField } from "./reasoning-summary-fields.js";
import { textOf } from "../../lib/text-format.js";
import { setupReasoningState, updateSetupReasoningField } from "./reasoning-fields.js";
import { normalizeProvider, defaultSetupProviderAddress } from "./validation.js";
import { modelProviderTraits, supportsProviderPromptCache } from "../../lib/model-provider-traits.js";
import { readSetupContextWindowFeedback } from "./context-window-feedback.js";

function savedTablesAccess(state) {
  if (state.existingModel) return state.existingModel.tablesAccess;
  return state.recoveryTablesAccess;
}

// A different connection requires a new route. Keep an explicit denial of Tables access.
export function resetConnectionRoute(state) {
  state.executionPolicy = "";
  if (state.tablesAccess === "disabled") return;
  // An omitted field would keep the saved denial on disk but show EA's checked default.
  const savedAccess = savedTablesAccess(state);
  const clearSavedGrant = savedAccess === "enabled";
  state.tablesAccess = clearSavedGrant ? "default" : savedAccess;
}

export function selectSetupProvider(state, value) {
  const provider = normalizeProvider(value);
  const providerChanged = state.provider !== provider;
  if (providerChanged) {
    state.modelId = "";
    resetConnectionRoute(state);
    state.baseUrl = defaultSetupProviderAddress(provider);
    suggestSetupContext(state, provider);
    Object.assign(state, setupReasoningState(), setupPromptCacheState());
  }
  state.provider = provider;
}

// Keep typed values (even if equal to the suggestion), saved profiles and managed server settings.
export function suggestSetupContext(state, providerType, model = "", container = null) {
  if (state.contextWindowEdited || state.existingModel) return;
  const previous = state.contextWindowSuggestion ?? state.defaultContextWindowTokens;
  if (state.contextWindowTokens !== previous) return;
  const traits = modelProviderTraits(providerType);
  const suggested = traits.contextWindowTokens ?? state.defaultContextWindowTokens;
  const limits = traits.contextWindowLimits;
  const id = model.replace(/-\d{4}-\d{2}-\d{2}$/u, "");
  const next = textOf(limits && Object.hasOwn(limits, id) ? Math.min(suggested, limits[id]) : suggested);
  if (!next) return;
  state.contextWindowSuggestion = next;
  state.contextWindowTokens = next;
  const input = container?.querySelector('[data-runtime-setup-field="context-window"]');
  if (input && input.value !== next) input.value = next;
}

// The selected server supplies this value. A new provider can suggest a different one.
export function setManagedSetupContext(state, tokens) {
  state.contextWindowEdited = false;
  state.contextWindowSuggestion = String(tokens);
  state.contextWindowTokens = state.contextWindowSuggestion;
}

export function editSetupContext(state, value) {
  state.contextWindowEdited = true;
  state.contextWindowTokens = value;
}

export function canEditSetupConnection(state) {
  if (!state.existingModel) return true;
  return Boolean(state.editableConnection?.revision);
}

export function hasSetupConnectionChanges(state) {
  const saved = state.existingModel;
  if (!saved) return true;
  if (state.provider !== saved.provider) return true;
  if (state.provider === "openai-chatgpt" && state.accountRef !== saved.accountRef) return true;
  if (state.modelId.trim() !== saved.model) return true;
  if (Number(state.contextWindowTokens) !== saved.contextWindowTokens)
    return true;
  if (state.supportsThinking !== saved.supportsThinking) return true;
  if (supportsProviderPromptCache(state.provider) && (state.promptCache === true) !== (saved.promptCache === true)) return true;
  if (hasSetupReasoningSummaryChanges(state)) return true;
  if (state.provider === "llamacpp") {
    const reasoning = setupReasoningState(saved);
    if (state.supportsThinking !== reasoning.supportsThinking) return true;
    if (state.reasoningBudgetMode !== reasoning.reasoningBudgetMode) return true;
    if (state.reasoningBudgetTokens !== reasoning.reasoningBudgetTokens) return true;
  }
  if (!["ollama", "llamacpp"].includes(state.provider)) return false;
  return state.baseUrl.trim().replace(/\/$/u, "") !== saved.baseUrl;
}

export function canContinueSavedConnection(state, apiKey = "") {
  if (!state.existingModel || !state.activation || apiKey) return false;
  if (!canEditSetupConnection(state)) return true;
  // Profile-only edits need saving but do not invalidate a pending embedding.
  if ((state.tablesAccess ?? "default") !== (state.existingModel.tablesAccess ?? "default")) return false;
  if (state.executionPolicy && state.executionPolicy !== state.existingModel.executionPolicy) return false;
  return !hasSetupConnectionChanges(state);
}

export function setupConnectionSubmitLabel(state, apiKey = "") {
  return canContinueSavedConnection(state, apiKey)
    ? "Continue"
    : "Save connection";
}

export function receiveSetupConnectionSaveError(state, error) {
  state.contextWindowFeedback = readSetupContextWindowFeedback(error);
  state.error = "";
  if (state.contextWindowFeedback) return;
  state.error = setupConnectionSaveError(error);
}

function setupConnectionSaveError(error) {
  if (error?.payload?.error === "setup_configuration_changed")
    return "Your connection changed in another window. Refresh this page before editing it again.";
  return "Could not save your connection. Check the model and connection details, then try again.";
}

export function updateSetupConnectionField(state, field, value, container) {
  if (!canEditSetupConnection(state)) return;
  if (field === "model-id") {
    state.modelId = value;
    suggestSetupContext(state, state.provider, value, container);
  }
  if (field === "context-window") editSetupContext(state, value);
  if (["ollama-base-url", "llamacpp-base-url"].includes(field)) state.baseUrl = value;
  if (updateSetupReasoningSummaryField(state, field, value)) return false;
  if (updateSetupPromptCacheField(state, field, value)) return true;
  return updateSetupReasoningField(state, field, value);
}

export function receiveSetupConnection(state, setup) {
  state.editableConnection = setup?.editableConnection || null;
  state.existingModel = setup?.existingModel || null;
  // Only an unchanged legacy profile may inherit its effective route.
  state.executionPolicy = state.existingModel?.executionPolicy;
  state.recoveryTablesAccess = setup?.recoveryTablesAccess === "disabled" ? "disabled" : undefined;
  state.tablesAccess = savedTablesAccess(state);
  Object.assign(state, setupReasoningState(state.existingModel || {}), setupPromptCacheState(state.existingModel || {}));
  Object.assign(state, setupReasoningSummaryState(state.existingModel || undefined));
  state.defaultContextWindowTokens = textOf(setup?.defaultContextWindowTokens);
  state.contextWindowEdited = false;
  state.contextWindowSuggestion = undefined;
  state.contextWindowTokens = textOf(
    state.existingModel?.contextWindowTokens ??
      setup?.defaultContextWindowTokens,
  );
  if (!state.existingModel) return;
  state.provider = state.existingModel.provider;
  state.accountRef = state.existingModel.accountRef || "";
  state.modelId = state.existingModel.model;
  state.baseUrl = state.existingModel.baseUrl || state.baseUrl;
  state.step = 1;
  if (state.editableConnection) {
    state.activation = { status: "restart_required" };
    return;
  }
  if (setup.status !== "ready") return;
  state.activation = { status: "restart_required" };
  state.step = 2;
}
