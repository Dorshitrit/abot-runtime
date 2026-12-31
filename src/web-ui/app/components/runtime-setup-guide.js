import { createChatgptSetupBinding } from "./chatgpt-accounts/setup-binding.js";
import { createManagedLlamaSetup } from "./runtime-setup/managed-llama-setup.js";
import { needsSetupRoute, selectSetupRoute } from "./runtime-setup/route-step.js";
import { refreshProfileTables, updateProfileTables } from "./runtime-setup/profile-tables.js";
import { runtimeSetupConnectionInput } from "./runtime-setup/connection-input.js";
import { chooseProviderOption, changesServerSelection } from "./runtime-setup/provider-selection.js";
import { createConnectionInspection } from "./runtime-setup/connection-inspection.js";
import { setupPromptCacheState } from "./runtime-setup/prompt-cache-fields.js";
import { setupReasoningSummaryState, setupReasoningSummaryInput } from "./runtime-setup/reasoning-summary-fields.js";
import { setupReasoningState } from "./runtime-setup/reasoning-fields.js";
import { textOf } from "../lib/text-format.js";
import { renderRuntimeSetup } from "./runtime-setup/rendering.js";
import { createSetupOptionalSteps } from "./runtime-setup/optional-steps.js";
import { createSetupViewState } from "./runtime-setup/view-state.js";
import {
  preserveConfigurationRecovery,
  requiresConfigurationRecovery,
  renderConfigurationRecovery,
} from "./runtime-setup/configuration-recovery.js";
import {
  canEditSetupConnection,
  canContinueSavedConnection,
  hasSetupConnectionChanges,
  receiveSetupConnection,
  selectSetupProvider,
  receiveSetupConnectionSaveError,
  setupConnectionSubmitLabel,
  updateSetupConnectionField,
} from "./runtime-setup/connection-state.js";
import {
  clearConnectionSecret,
  readConnectionSecret,
  showConnectionFieldError,
} from "./runtime-setup/connection-form.js";
import {
  clearSetupContextWindowFeedback,
  focusSetupContextWindowFeedback,
} from "./runtime-setup/context-window-feedback.js";
import {
  DEFAULT_OLLAMA_BASE_URL,
  normalizeProvider,
} from "./runtime-setup/validation.js";

export { buildRuntimeSetupCommands } from "./runtime-setup/commands.js";
export {
  validateRuntimeSetupBaseUrl,
  validateRuntimeSetupModelId,
} from "./runtime-setup/validation.js";

export function createRuntimeSetupGuide({
  container,
  conversationRegion,
  loadSetup,
  inspectConnection,
  chatgptClient,
  managedLlamaClient,
  saveSetup,
  setPlugin,
  applySetup,
  onFirstModelReady,
  getEnvironmentId = () => "",
  openConfiguration = () => {},
  ...optionalStepDependencies
}) {
  const initialState = () => ({
    ...setupReasoningState(),
    ...setupPromptCacheState(),
    ...setupReasoningSummaryState(),
    providers: [],
    canManageLlama: Boolean(managedLlamaClient?.getManagedLlamaServer),
    llamaMode: "manual",
    tablesAccess: undefined,
    executionPolicy: "",
    provider: "",
    modelId: "",
    contextWindowTokens: "",
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    step: 0,
    loading: false,
    saving: false,
    applying: false,
    loaded: false,
    loadFailed: false,
    error: "",
    activation: null,
    existingModel: null,
    editableConnection: null,
    finishAttempted: false,
  });
  const state = initialState();
  let availability = { status: "loading" };
  let environmentId = getEnvironmentId();
  let revision = 0;
  let bound = false;
  let onCheckAgain = () => {};
  let onApplied = () => {};
  let newModelSaved = false;
  const viewState = createSetupViewState(container);
  const chatgpt = createChatgptSetupBinding({ state, client: chatgptClient, getEnvironmentId,
    getContainer: () => state.step === 1 ? container : null,
    getProvider: () => ({ type: state.provider }), getAccountRef: () => state.accountRef || "",
    render: paint, modelField: "modelId" });
  const connectionInspection = createConnectionInspection({ state, container, inspectConnection, getEnvironmentId });
  const optionalSteps = createSetupOptionalSteps({
    container, getEnvironmentId, getPreferredProvider: () => state.provider,
    ...optionalStepDependencies,
    getConnectionModels: connectionInspection.getModels,
    setPlugin: (input) => state.editableConnection ? setPlugin(input, state.editableConnection.revision) : setPlugin(input),
    loadManagedServer: managedLlamaClient?.getManagedLlamaServer ? () => managedLlamaClient.getManagedLlamaServer(getEnvironmentId()) : undefined,
    onChange: paint, goToStep,
  });
  const { embedding, plugins, tables, tablesStep, afterComputer, readyStep } = optionalSteps;

  function managedAvailable() { return state.provider === "llamacpp" && canEditSetupConnection(state) && guideShouldBeVisible(); }
  const { binding: managed, invalidate: invalidateManaged, reset: resetManaged,
    blocked: managedBlocked, gate: managedGate, mount: mountManaged,
    change: managedChange, click: managedClick } = createManagedLlamaSetup({
    container, state, client: managedLlamaClient, getEnvironmentId,
    isAvailable: managedAvailable,
    isHostBusy: () => state.loading || state.saving || state.applying || state.checkingConnection,
    isForward: control => control.type === "submit" && state.step === 1,
    modelField: "modelId", idPrefix: "runtimeSetupManaged",
    onReady: () => { clearSecret(); paint(); },
    onUseOllama: () => selectConnection("ollama"),
  });

  function goToStep(step) {
    clearSetupContextWindowFeedback(state, container);
    state.step = step;
    state.error = "";
    paint({ focus: true });
    optionalSteps.load(step);
  }

  function clearSecret() {
    clearConnectionSecret(container);
    embedding.clearSecret();
  }

  function reset() {
    resetManaged();
    newModelSaved = false;
    chatgpt.reset();
    connectionInspection.reset();
    clearSetupContextWindowFeedback(state, container);
    revision += 1;
    optionalSteps.reset();
    viewState.reset();
    clearSecret();
    Object.assign(state, initialState());
  }

  function operationIsCurrent(operationRevision, operationEnvironment) {
    if (operationRevision !== revision) return false;
    return operationEnvironment === getEnvironmentId();
  }

  function guideShouldBeVisible() {
    return availability.showGuide !== false && ["checking", "error", "setup_required"].includes(availability.status);
  }

  function paint({ focus = false } = {}) {
    if (!guideShouldBeVisible()) return;
    if (requiresConfigurationRecovery(availability)) {
      clearSecret();
      container.innerHTML = renderConfigurationRecovery(availability);
      return;
    }
    viewState.capture();
    clearSecret();
    container.innerHTML = tables?.personalizing()
      ? tables.markup()
      : renderRuntimeSetup(state, availability, optionalSteps.projection(state.step));
    chatgpt.mount();
    mountManaged();
    optionalSteps.afterPaint(state.step, { restoreFocus: viewState.canRestoreFocus() });
    viewState.restore({ focus, busy: controlsAreBusy() });
  }

  async function loadOptions() {
    if (state.loading) return;
    clearSetupContextWindowFeedback(state, container);
    const operationRevision = ++revision;
    const operationEnvironment = getEnvironmentId();
    state.loading = true;
    state.loadFailed = false;
    state.error = "";
    paint();
    try {
      const payload = await loadSetup();
      if (!operationIsCurrent(operationRevision, operationEnvironment)) return;
      if (requiresConfigurationRecovery(payload?.setup))
        availability = { ...availability, recovery: payload.setup.recovery, message: payload.setup.message };
      state.providers = (payload?.setup?.providers || []).filter((provider) =>
        normalizeProvider(provider.id),
      );
      receiveSetupConnection(state, payload.setup);
      newModelSaved ||= Boolean(state.editableConnection);
      state.loaded = true;
    } catch {
      if (!operationIsCurrent(operationRevision, operationEnvironment)) return;
      state.loadFailed = true;
      state.error = "Could not load connection options. Try again.";
    } finally {
      if (operationIsCurrent(operationRevision, operationEnvironment)) {
        state.loading = false;
        paint();
        if (state.step === 2) void embedding.load();
      }
    }
  }

  function fieldError(field, message) {
    state.error = message;
    paint();
    showConnectionFieldError(container, field);
  }

  const connectionInput = () => runtimeSetupConnectionInput(state, container, fieldError);

  async function submitConnection() {
    if (managed.isBusy() || managedBlocked()) return;
    const input = connectionInput();
    if (!input) return;
    if (state.managedLlama && managedAvailable() && managed.state.mode === "managed") {
      input.managedLlama = true;
      if (state.managedLlamaRevision) input.managedLlamaRevision = state.managedLlamaRevision;
      delete input.apiKey;
    }
    clearSetupContextWindowFeedback(state, container);
    const connectionChanged = hasSetupConnectionChanges(state);
    const serverChanged = state.existingModel && (input.apiKey || input.baseUrl !== state.existingModel.baseUrl);
    const operationRevision = ++revision;
    const operationEnvironment = getEnvironmentId();
    state.saving = true;
    state.error = "";
    clearSecret();
    paint();
    try {
      const payload = await saveSetup({ ...input, deferActivation: true });
      if (!operationIsCurrent(operationRevision, operationEnvironment)) return;
      if (
        !["ready", "restart_required"].includes(payload?.activation?.status)
      ) {
        throw new Error("Setup activation unavailable");
      }
      newModelSaved ||= !state.existingModel;
      state.activation = payload.activation;
      state.providers = payload.setup?.providers || state.providers;
      state.editableConnection = payload.setup?.editableConnection || null;
      state.existingModel = payload.setup?.existingModel || {
        provider: state.provider,
        model: state.modelId,
        executionPolicy: state.executionPolicy,
        tablesAccess: state.tablesAccess,
        contextWindowTokens: Number(state.contextWindowTokens),
        baseUrl: state.baseUrl,
        ...setupReasoningSummaryInput(state.provider, state.reasoningSummary),
      };
      state.tablesAccess = state.existingModel.tablesAccess;
      if (payload.setup?.existingModel?.provider === "llamacpp")
        Object.assign(state, setupReasoningState(state.existingModel));
      if (connectionChanged || payload.embeddingInvalidated)
        embedding.invalidateConnection(Boolean(serverChanged || payload.embeddingInvalidated));
      state.finishAttempted = false;
      state.step = 2;
    } catch (error) {
      if (!operationIsCurrent(operationRevision, operationEnvironment)) return;
      receiveSetupConnectionSaveError(state, error);
    } finally {
      delete input.apiKey;
      if (operationIsCurrent(operationRevision, operationEnvironment)) {
        state.saving = false;
        paint({ focus: true });
        focusSetupContextWindowFeedback(container, state.contextWindowFeedback, viewState.canRestoreFocus());
        if (state.step === 2) void embedding.load();
      }
    }
  }

  async function applyConnection() {
    const operationRevision = ++revision;
    const operationEnvironment = getEnvironmentId();
    let activated = false;
    state.applying = true;
    state.finishAttempted = true;
    state.error = "";
    clearSecret();
    paint();
    try {
      const payload = await applySetup();
      if (!operationIsCurrent(operationRevision, operationEnvironment)) return;
      if (
        !["ready", "restart_required"].includes(payload?.activation?.status)
      ) {
        throw new Error("Setup activation unavailable");
      }
      state.activation = payload.activation;
      state.step = readyStep;
      if (state.activation.status !== "ready") return;
      activated = true;
      if (!newModelSaved) return await onApplied();
      newModelSaved = false;
      const proceed = await onFirstModelReady?.(operationEnvironment);
      if (proceed === false || !operationIsCurrent(operationRevision, operationEnvironment)) return;
      if (!tables) return await onApplied();
      await tables.personalize(state.existingModel, onApplied);
    } catch {
      if (!operationIsCurrent(operationRevision, operationEnvironment)) return;
      state.error = activated
        ? "Connection applied. Reload the model catalog."
        : "Could not apply your saved connection. Try again when your agent is idle.";
    } finally {
      if (operationIsCurrent(operationRevision, operationEnvironment)) {
        state.applying = false;
        paint({ focus: true });
      }
    }
  }

  function controlsAreBusy(includeConnectionInspection = true) {
    if (requiresConfigurationRecovery(availability)) return true;
    if (managed.isBusy()) return true;
    if (
      (includeConnectionInspection && state.checkingConnection) ||
      state.loading ||
      state.saving ||
      state.applying ||
      embedding.state.busy ||
      plugins.state.busy || tables?.state.busy
    )
      return true;
    return availability.status === "checking";
  }

  function submit(event) {
    event.preventDefault();
    if (controlsAreBusy()) return;
    if (state.step === 0) {
      if (state.loaded && state.provider) goToStep(1);
      return;
    }
    if (state.step === 1) {
      if (managedBlocked() || needsSetupRoute(state)) return;
      const replacementKey = readConnectionSecret(container);
      if (!state.managedLlama && canContinueSavedConnection(state, replacementKey)) goToStep(2);
      else void submitConnection();
      return;
    }
    if (state.step === 2) {
      void embedding.submit();
      return;
    }
    if (state.step === 3) {
      if (!plugins.next()) goToStep(4);
      return;
    }
    if (state.step === tablesStep || tables?.personalizing()) return void tables.submit();
    if (optionalSteps.canContinueComputer(state.step)) goToStep(afterComputer);
  }

  function click(event) {
    if (managedClick(event)) return;
    const button = event.target.closest?.("[data-runtime-setup-action]");
    const action = button?.dataset.runtimeSetupAction;
    if (requiresConfigurationRecovery(availability)) {
      if (availability.status === "checking") return;
      if (action === "configuration") openConfiguration();
      if (action === "check") void onCheckAgain();
      return;
    }
    if (tables?.personalizing()) return void tables.click(action);
    if (!action || controlsAreBusy()) return;
    if (action === "inspect-model-connection" && state.step === 1) { void connectionInspection.check(embedding.reconcileConnectionCatalog); return; }
    const setupWasApplied =
      state.finishAttempted && state.activation?.status === "ready";
    if (setupWasApplied && action !== "check") return;
    if (action === "apply" && state.step === readyStep) {
      void applyConnection();
      return;
    }
    if (
      action === "check" &&
      (state.step < 2 ||
        (state.activation?.status === "ready" && state.step === readyStep))
    ) {
      clearSecret();
      void onCheckAgain();
      return;
    }
    if (action === "reload") return void loadOptions();
    if (action === "review-embedding" && state.step === readyStep) return goToStep(2);
    if (action === "skip-embedding" && state.step === 2) {
      goToStep(3);
      return;
    }
    if (action === "skip-computer" && state.step === 4 && optionalSteps.hasComputerStep) {
      goToStep(afterComputer);
      return;
    }
    if (state.step === tablesStep && action === "skip-tables") {
      tables.reset();
      goToStep(readyStep);
      return;
    }
    if (state.step === tablesStep && action.startsWith("tables-")) return void tables.click(action);
    if (state.step === 3 && action.startsWith("plugins-")) {
      if (action === "plugins-reload") void plugins.load(true);
      else plugins.click(action, button);
      return;
    }
    if (state.step === 3 && action === "back" && plugins.back()) return;
    if (action.startsWith("embedding-") && state.step === 2) {
      embedding.click(action);
      return;
    }
    if (action === "back")
      goToStep(Math.max(canEditSetupConnection(state) ? 0 : 1, state.step - 1));
  }

  function input(event) {
    if (controlsAreBusy(false)) return;
    if (tables?.personalizing()) return tables.input(event.target);
    if (event.target.dataset?.managedLlamaField) { invalidateManaged(); managedGate(); return; }
    const target = event.target.closest?.("[data-runtime-setup-field]");
    const field = target && connectionInspection.inputField(target);
    if (!field || field.dataset.runtimeSetupField === "execution-policy") return;
    if (state.step === tablesStep) return tables.input(field);
    if (state.step === 1 && field.dataset.runtimeSetupField === "model-tables")
      updateProfileTables(state, field.checked);
    if (state.step === 1 && changesServerSelection(field.dataset.runtimeSetupField)) { invalidateManaged(); managedGate(); }
    if (state.step === 2) {
      embedding.input(field.dataset.runtimeSetupField, textOf(field.value));
      return;
    }
    clearSetupContextWindowFeedback(state, container);
    field.removeAttribute?.("aria-invalid");
    const value = field.type === "checkbox" ? field.checked : textOf(field.value);
    const rerender = updateSetupConnectionField(state, field.dataset.runtimeSetupField, value, container);
    if (field.dataset.runtimeSetupField === "model-id") connectionInspection.refreshModelWarning();
    if (rerender) {
      const key = readConnectionSecret(container);
      paint();
      const input = container.querySelector('[data-runtime-setup-field="api-key"]');
      if (input) input.value = key;
    }
    syncSubmitLabel();
  }

  function syncSubmitLabel(action = container.querySelector('.runtime-setup-action[type="submit"]')) {
    if (action) action.textContent = setupConnectionSubmitLabel(state, readConnectionSecret(container));
  }

  function change(event) {
    if (event.target.dataset?.managedLlamaField === "mode") connectionInspection.reset();
    if (tables?.personalizing()) return;
    if (managedChange(event)) {
      if (event.target.dataset.managedLlamaField === "mode") paint();
      return;
    }
    if (controlsAreBusy(false)) return;
    const field = event.target.closest?.("[data-runtime-setup-field]");
    if (field?.dataset.runtimeSetupField === "execution-policy") {
      const action = container.querySelector('.runtime-setup-action[type="submit"]');
      if (selectSetupRoute(state, state.provider, field, action)) {
        refreshProfileTables(state, container);
        syncSubmitLabel(action);
      }
      return;
    }
    if (state.checkingConnection) return;
    if (state.step === 2) {
      embedding.change(field?.dataset.runtimeSetupField, textOf(field?.value));
      return;
    }
    if (!canEditSetupConnection(state) || field?.dataset.runtimeSetupField !== "provider") return;
    selectConnection(field.value);
  }
  function selectConnection(option) {
    clearSetupContextWindowFeedback(state, container);
    selectSetupProvider(state, chooseProviderOption(state, option, resetManaged).value);
    connectionInspection.reset();
    state.error = "";
    paint({ focus: state.step === 1 });
    container.querySelector('[data-runtime-setup-field="provider"]:checked')?.focus?.({ preventScroll: true });
  }

  function bind({ onCheckAgain: checkAgain = () => {}, onApplied: applied = checkAgain } = {}) {
    onCheckAgain = checkAgain;
    onApplied = applied;
    if (bound) return;
    bound = true;
    container.addEventListener("submit", submit);
    container.addEventListener("click", click);
    container.addEventListener("input", input);
    container.addEventListener("change", change);
  }

  function render(setup) {
    const incoming = setup || { status: "loading" };
    availability = environmentId === getEnvironmentId()
      ? preserveConfigurationRecovery(availability, incoming)
      : incoming;
    if (requiresConfigurationRecovery(availability)) reset();
    if (environmentId !== getEnvironmentId()) {
      reset();
      environmentId = getEnvironmentId();
    }
    const visible = guideShouldBeVisible();
    container.hidden = !visible;
    conversationRegion.hidden = visible;
    if (!visible) {
      reset();
      container.replaceChildren();
      return;
    }
    paint();
    if (requiresConfigurationRecovery(availability)) return;
    if (!state.loaded && !state.loading && !state.loadFailed)
      void loadOptions();
  }

  function focusAction() {
    container.querySelector('[data-runtime-setup-action="check"]')?.focus?.();
  }

  function dispose() {
    reset();
    container.replaceChildren();
  }

  return { bind, clearSecret, dispose, focusAction, render };
}
