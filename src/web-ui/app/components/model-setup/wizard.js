import { createChatgptSetupBinding } from "../chatgpt-accounts/setup-binding.js";
import { createManagedLlamaSetup } from "../runtime-setup/managed-llama-setup.js";
import { chooseProviderOption, changesServerSelection } from "../runtime-setup/provider-selection.js";
import { createConnectionInspection } from "../runtime-setup/connection-inspection.js";
import { setupPromptCacheState, updateSetupPromptCacheField } from "../runtime-setup/prompt-cache-fields.js";
import { setupReasoningSummaryState, updateSetupReasoningSummaryField } from "../runtime-setup/reasoning-summary-fields.js";
import { setupReasoningState, updateSetupReasoningField } from "../runtime-setup/reasoning-fields.js";
import { defaultSetupProviderAddress } from "../runtime-setup/validation.js";
import { editSetupContext, suggestSetupContext } from "../runtime-setup/connection-state.js";
import { textOf } from "../../lib/text-format.js";
import {
  clearConnectionSecret,
  readConnectionSecret,
  showConnectionFieldError,
} from "../runtime-setup/connection-form.js";
import { needsSetupRoute, selectSetupRoute } from "../runtime-setup/route-step.js";
import { DEFAULT_OLLAMA_BASE_URL } from "../runtime-setup/validation.js";
import { createSetupViewState } from "../runtime-setup/view-state.js";
import {
  clearModelContextWindowFeedback,
  renderModelContextWindowFeedback,
} from "./context-window-feedback.js";
import { createModelSaveFlow } from "./save-flow.js";
import {
  MODEL_SETUP_ID,
  renderModelHeading,
  modelSetupFooter,
  modelSetupMarkup,
  renderModelFields,
  renderModelProviderChoices,
  renderModelReview,
} from "./rendering.js";
import {
  modelProviderType,
  modelSetupInput,
  requiresModelSaveCredential,
  selectedModelProvider,
  suggestIdentifier,
  validateModelDraft,
} from "./validation.js";

export function createModelSetupWizard({
  root,
  getEnvironmentId = () => "",
  loadSetup,
  inspectConnection,
  chatgptClient,
  managedLlamaClient,
  saveModel,
  applySetup,
  beginRuntimeMutation = () => true,
  endRuntimeMutation = () => {},
  onSaved = () => {},
  onDeferred = async () => true,
  onComplete = async () => true,
  onClosed = () => {},
}) {
  const dialog = root.ownerDocument.createElement("dialog");
  dialog.className = "model-setup-dialog";
  dialog.setAttribute("aria-labelledby", `${MODEL_SETUP_ID}Title`);
  root.append(dialog);
  const state = {};
  const viewState = createSetupViewState(dialog);
  const chatgpt = createChatgptSetupBinding({ state, client: chatgptClient, getEnvironmentId,
    getContainer: () => state.step === 1 && dialog.open ? modelForm : null,
    getProvider: () => ({ type: selectedModelProvider(state)?.type || state.choice.replace("new:", ""), existing: Boolean(selectedModelProvider(state)) }),
    getAccountRef: () => selectedModelProvider(state)?.accountRef || state.accountRef || "",
    render: () => render(), modelField: "model" });
  let generation = 0;
  let modelForm = null;
  let formChoice = "";
  let requestedProviderId = "";

  function managedAvailable() { return dialog.open && state.choice === "new:llamacpp" && !state.saved; }
  const { binding: managed, invalidate: invalidateManaged, reset: resetManaged,
    blocked: managedBlocked, gate: managedGate, mount: mountManaged,
    change: managedChange, click: managedClick } = createManagedLlamaSetup({
    container: dialog, state, client: managedLlamaClient, getEnvironmentId,
    isAvailable: managedAvailable, isHostBusy: () => state.busy || state.checkingConnection,
    isForward: control => ["next", "finish"].includes(control.dataset.modelAction) && state.step > 0,
    modelField: "model", idPrefix: "addModelSetupManaged",
    onUseOllama: () => selectConnection("new:ollama"),
    onReady: ready => {
      if (!state.profileEdited) state.profileId = suggestIdentifier(ready.model, state.profileIds);
      clearSecret();
      formChoice = "";
      render();
    },
  });

  const connectionInspection = createConnectionInspection({
    state, container: dialog, inspectConnection, getEnvironmentId,
  });
  const beginOperation = () => ({
    generation: ++generation,
    environment: getEnvironmentId(),
  });
  const isCurrent = (operation) =>
    operation.generation === generation &&
    operation.environment === getEnvironmentId() &&
    dialog.open;
  const clearSecret = () => {
    if (modelForm) clearConnectionSecret(modelForm);
  };

  function reset() {
    resetManaged();
    chatgpt.reset();
    connectionInspection.reset();
    clearSecret();
    viewState.reset();
    Object.assign(state, {
      ...setupReasoningState(),
      ...setupPromptCacheState(),
      ...setupReasoningSummaryState(),
      providers: [],
      profileIds: [],
      choice: "",
      canManageLlama: Boolean(managedLlamaClient?.getManagedLlamaServer),
      llamaMode: "manual",
      executionPolicy: "",
      model: "",
      contextWindowTokens: "",
      contextWindowEdited: false,
      contextWindowSuggestion: undefined,
      contextWindowFeedback: null,
      profileId: "",
      profileEdited: false,
      newProviderId: "",
      baseUrl: DEFAULT_OLLAMA_BASE_URL,
      step: 0,
      loaded: false,
      busy: "",
      error: "",
      notice: "",
      saved: null,
      applied: false,
      credentialSavedFor: "",
      saveOutcomeUncertain: false,
    });
    modelForm = null;
    formChoice = "";
  }

  function close(completed = false) {
    if (state.busy || state.checkingConnection || managed.isBusy()) return false;
    resetManaged();
    const wasOpen = dialog.open;
    generation += 1;
    chatgpt.reset();
    clearSecret();
    state.saveOutcomeUncertain = false;
    dialog.close();
    dialog.replaceChildren();
    modelForm = null;
    if (wasOpen) onClosed({ completed });
    return true;
  }

  function showFieldError(result) {
    state.step = 1;
    state.error = result.message;
    render();
    showConnectionFieldError(
      modelForm,
      result.field,
      `${MODEL_SETUP_ID}Error`,
      MODEL_SETUP_ID,
    );
  }

  function readRequest() {
    if (managed.isBusy() || managedBlocked()) return null;
    const result = validateModelDraft(state);
    if (!result.valid) {
      clearSecret();
      showFieldError(result);
      return null;
    }
    const apiKey = state.managedLlama ? "" : readConnectionSecret(modelForm);
    if (requiresModelSaveCredential(state) && !apiKey) {
      showFieldError({
        field: "api-key",
        message: "Enter an API key for this connection.",
      });
      return null;
    }
    const input = modelSetupInput(state, result, apiKey);
    if (state.managedLlama && managedAvailable() && managed.state.mode === "managed") {
      input.managedLlama = true;
      if (state.managedLlamaRevision) input.managedLlamaRevision = state.managedLlamaRevision;
      delete input.apiKey;
    }
    return input;
  }

  const settleStaleOperation = (operation) => {
    if (
      operation.generation === generation &&
      operation.environment !== getEnvironmentId()
    ) {
      state.busy = "";
      close();
    }
  };

  const flow = createModelSaveFlow({
    state,
    beginOperation,
    isCurrent,
    settleStaleOperation,
    readRequest,
    clearSecret,
    render,
    closeCompleted: () => close(true),
    saveModel,
    applySetup,
    beginRuntimeMutation,
    endRuntimeMutation,
    onSaved,
    onDeferred,
    onComplete,
  });

  function render({ focus = false } = {}) {
    if (!dialog.open) return;
    viewState.capture();
    renderModelHeading(dialog, state);
    const providers = dialog.querySelector("[data-model-providers]");
    providers.hidden = state.step !== 0;
    providers.inert = Boolean(state.busy);
    if (state.step === 0)
      providers.innerHTML = renderModelProviderChoices(state);
    if (state.choice && formChoice !== state.choice) {
      clearSecret();
      modelForm.innerHTML = renderModelFields(state);
      formChoice = state.choice;
    }
    modelForm.hidden = state.step !== 1;
    chatgpt.mount();
    modelForm.inert = state.step !== 1 || Boolean(state.busy);
    const key = modelForm.querySelector('[data-runtime-setup-field="api-key"]');
    if (key) key.required = requiresModelSaveCredential(state);
    const review = dialog.querySelector("[data-model-review]");
    review.hidden = state.step !== 2;
    if (state.step === 2) review.innerHTML = renderModelReview(state);
    const feedback = dialog.querySelector("[data-model-feedback]");
    feedback.textContent =
      state.error ||
      state.notice ||
      (state.busy
        ? `${state.busy === "saving" ? "Saving model" : state.busy === "applying" ? "Applying model" : state.busy === "refreshing" ? "Refreshing model list" : "Loading providers"}…`
        : "");
    feedback.setAttribute("role", state.error ? "alert" : "status");
    dialog.querySelector('[data-model-action="reload"]').hidden =
      state.loaded || !state.error;
    dialog.querySelector("[data-wizard-footer]").innerHTML =
      modelSetupFooter(state);
    mountManaged();
    dialog
      .querySelector(".runtime-setup-panel")
      .setAttribute("aria-busy", Boolean(state.busy).toString());
    viewState.restore({ focus, busy: Boolean(state.busy) });
    renderModelContextWindowFeedback(
      state,
      modelForm,
      viewState.canRestoreFocus(),
    );
  }

  async function load() {
    const operation = beginOperation();
    state.busy = "loading";
    state.error = "";
    render();
    try {
      const payload = await loadSetup();
      if (!isCurrent(operation)) return false;
      state.providers = Array.isArray(payload.providers)
        ? payload.providers
        : [];
      state.defaultContextWindowTokens = textOf(payload.defaultContextWindowTokens);
      state.contextWindowTokens = state.defaultContextWindowTokens;
      state.profileIds = Array.isArray(payload.profileIds)
        ? payload.profileIds
        : [];
      if (requestedProviderId) {
        const provider = state.providers.find(
          (entry) => entry.id === requestedProviderId,
        );
        if (provider) {
          state.choice = `existing:${provider.id}`;
          suggestSetupContext(state, provider.type);
          state.step = 1;
        } else
          state.error =
            "That provider is unavailable. Choose another connection.";
      }
      state.loaded = true;
      return true;
    } catch {
      if (isCurrent(operation))
        state.error = "Could not load provider connections. Try again.";
      return false;
    } finally {
      if (isCurrent(operation)) {
        state.busy = "";
        render({ focus: true });
      } else settleStaleOperation(operation);
    }
  }

  async function open({ providerId, providerList } = {}) {
    if (dialog.open) return false;
    reset();
    requestedProviderId = providerId || "";
    state.providerList = providerId ? "saved" : providerList;
    dialog.innerHTML = modelSetupMarkup(state);
    modelForm = dialog.querySelector("[data-model-form]");
    dialog.showModal();
    return load();
  }

  function next() {
    if (state.busy || state.checkingConnection || managed.isBusy() || !state.loaded) return;
    if (state.step > 0 && managedBlocked()) return;
    if (state.step === 0 && state.choice) {
      state.step = 1;
      state.error = "";
      render({ focus: true });
      return;
    }
    if (state.step !== 1 || needsSetupRoute(state, modelProviderType(state))) return;
    const result = validateModelDraft(state);
    if (!result.valid) {
      showFieldError(result);
      return;
    }
    if (!modelForm.reportValidity()) return;
    state.step = 2;
    state.error = "";
    render({ focus: true });
  }

  function input(event) {
    if (state.busy || managed.isBusy() || state.saved || state.step !== 1) return;
    if (event.target.dataset.managedLlamaField) { invalidateManaged(); managedGate(); return; }
    const target = connectionInspection.inputField(event.target);
    const field = target?.dataset.runtimeSetupField;
    if (!field || field === "execution-policy") return;
    if (changesServerSelection(field)) { invalidateManaged(); managedGate(); }
    if (field === "api-key") {
      event.target.removeAttribute("aria-invalid");
      return;
    }
    clearModelContextWindowFeedback(state, modelForm);
    state.saveOutcomeUncertain = false;
    const value = textOf(target.value);
    if (field === "model-id") {
      state.model = value;
      suggestSetupContext(state, modelProviderType(state), value, modelForm);
      if (!state.profileEdited) {
        state.profileId = value
          ? suggestIdentifier(value, state.profileIds)
          : "";
        modelForm.querySelector(
          '[data-runtime-setup-field="profile-id"]',
        ).value = state.profileId;
      }
    }
    if (field === "context-window") editSetupContext(state, value);
    if (field === "profile-id") {
      state.profileId = value;
      state.profileEdited = true;
    }
    if (field === "connection-id") state.newProviderId = value;
    if (["ollama-base-url", "llamacpp-base-url"].includes(field)) state.baseUrl = value;
    updateSetupPromptCacheField(state, field, event.target.checked);
    updateSetupReasoningSummaryField(state, field, value);
    if (updateSetupReasoningField(state, field, event.target.type === "checkbox" ? event.target.checked : value)) {
      const apiKey = readConnectionSecret(modelForm);
      formChoice = "";
      render();
      const keyInput = modelForm.querySelector('[data-runtime-setup-field="api-key"]');
      if (keyInput) keyInput.value = apiKey;
    }
    const key = modelForm.querySelector('[data-runtime-setup-field="api-key"]');
    if (key) key.required = requiresModelSaveCredential(state);
    target.removeAttribute("aria-invalid");
    if (field === "model-id") connectionInspection.refreshModelWarning();
  }

  dialog.addEventListener("input", input);
  dialog.addEventListener("change", (event) => {
    if (event.target.dataset.managedLlamaField === "mode") connectionInspection.reset();
    if (managedChange(event)) {
      if (event.target.dataset.managedLlamaField !== "mode") return;
      if (!state.profileEdited) state.profileId = "";
      formChoice = "";
      render();
      return;
    }
    if (managed.isBusy() || state.busy || state.saved) return;
    if (event.target.dataset.runtimeSetupField === "execution-policy") {
      selectSetupRoute(state, modelProviderType(state), event.target, dialog.querySelector('[data-model-action="next"]'));
      return;
    }
    if (state.checkingConnection) return;
    if (
      state.step !== 0 ||
      event.target.dataset.runtimeSetupField !== "provider"
    )
      return;
    selectConnection(event.target.value);
  });
  function selectConnection(option) {
    clearSecret();
    clearModelContextWindowFeedback(state, modelForm);
    state.saveOutcomeUncertain = false;
    const { value, changed: providerChanged } = chooseProviderOption(state, option, resetManaged);
    if (providerChanged) { formChoice = ""; state.model = ""; state.executionPolicy = ""; }
    const resetSuggestedProfile = providerChanged && !state.profileEdited;
    if (resetSuggestedProfile) state.profileId = "";
    state.choice = value;
    connectionInspection.reset();
    if (providerChanged) {
      state.baseUrl = defaultSetupProviderAddress(state.choice.replace("new:", ""));
      suggestSetupContext(state, modelProviderType(state));
      Object.assign(state, setupReasoningState(), setupPromptCacheState());
    }
    state.newProviderId = selectedModelProvider(state)
      ? ""
      : suggestIdentifier(
          state.choice.replace("new:", ""),
          state.providers.map((entry) => entry.id),
          "provider",
        );
    state.error = "";
    render({ focus: state.step === 1 });
    if (!state.step) dialog.querySelector('[data-runtime-setup-field="provider"]:checked')?.focus({ preventScroll: true });
  }
  dialog.addEventListener("submit", (event) => {
    event.preventDefault();
    next();
  });
  dialog.addEventListener("click", (event) => {
    if (managedClick(event)) return;
    if (managed.isBusy()) return;
    const action = event.target.closest?.("[data-model-action]")?.dataset
      .modelAction;
    if (!action || state.busy || state.checkingConnection) return;
    if (action === "inspect-model-connection") { void connectionInspection.check(); return; }
    if (action === "cancel") close();
    if (action === "reload") void load();
    if (action === "add-provider" && state.step === 0 && !state.providers.length) {
      state.providerList = "new";
      state.error = "";
      render({ focus: true });
    }
    if (action === "next") next();
    if (action === "finish" && state.step === 2 && !managedBlocked()) void flow.finish();
    if (action === "back" && !state.saved) {
      if (state.step === 1) clearSecret();
      state.step = Math.max(0, state.step - 1);
      state.error = "";
      render({ focus: true });
    }
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!state.busy) close();
  });

  return {
    open,
    close: () => close(),
    isOpen: () => dialog.open,
    isBusy: () => Boolean(state.busy) || managed.isBusy(),
    dispose: () => {
      resetManaged();
      chatgpt.reset();
      generation += 1;
      clearSecret();
      state.saveOutcomeUncertain = false;
      dialog.close();
      dialog.remove();
    },
  };
}
