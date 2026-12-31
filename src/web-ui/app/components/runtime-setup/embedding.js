import {
  embeddingProviderAcceptsCredential,
  embeddingProviderHasAddress,
  isEmbeddingProviderType,
  isNewEmbeddingProviderChoice,
  isValidEmbeddingConnectionId,
  listedEmbeddingModels,
  resetEmbeddingProviderSelection,
  usesLlamaConnectionCatalog,
} from "./embedding-provider-options.js";
import { applySavedEmbeddingProviderReceipt } from "./embedding-provider-receipt.js";
import { syncModelChoices } from "./model-choices.js";
import { textOf } from "../../lib/text-format.js";
import { canDiscoverEmbeddingModels, describeEmbeddingModelDiscovery } from "../../lib/embedding-model-discovery.js";
import { renderEmbeddingSetup, syncManagedEmbeddingCheck } from "./embedding-rendering.js";
import {
  DEFAULT_OLLAMA_BASE_URL,
  defaultSetupProviderAddress,
  validateRuntimeSetupBaseUrl,
  validateRuntimeSetupModelId,
} from "./validation.js";

export function createEmbeddingSetupStep({
  container,
  getEnvironmentId,
  getPreferredProvider = () => "",
  getConnectionModels = () => [],
  loadStatus,
  loadManagedServer,
  discoverModels,
  saveEmbedding,
  onChange,
  onComplete,
}) {
  const state = {
    status: null,
    providers: [],
    provider: "",
    model: "",
    modelSource: null,
    newProviderId: "",
    useApiKey: false,
    baseUrl: DEFAULT_OLLAMA_BASE_URL,
    models: [],
    busy: false,
    loaded: false,
    error: "",
    message: "",
    managedServer: null,
    managedLlamaEmbedding: false,
    managedAvailable: Boolean(loadManagedServer),
    managedCheck: null,
  };
  let loadedConnectionProvider = "";
  let preferConnectionProvider = false;
  let generation = 0;
  const isCurrentEmbeddingOperation = (revision, environment) =>
    revision === generation && environment === getEnvironmentId();
  const selectedProvider = () =>
    state.providers.find((entry) => entry.id === state.provider);
  const selectedProviderType = () =>
    selectedProvider()?.type || state.provider.replace("new:", "");
  const availableModels = () =>
    listedEmbeddingModels(state, getPreferredProvider(), getConnectionModels);
  const hasUnchangedEmbeddingSelection = () =>
    state.status?.enabled === true &&
    state.provider === state.status.providerId &&
    state.model.trim() === state.status.model;

  function clearSecret() {
    const input = container.querySelector(
      '[data-runtime-setup-field="embedding-key"]',
    );
    if (input) input.value = "";
  }

  function reset() {
    generation += 1;
    loadedConnectionProvider = "";
    preferConnectionProvider = false;
    clearSecret();
    Object.assign(state, {
      status: null,
      providers: [],
      provider: "",
      model: "",
      modelSource: null,
      newProviderId: "",
      useApiKey: false,
      baseUrl: DEFAULT_OLLAMA_BASE_URL,
      models: [],
      busy: false,
      loaded: false,
      error: "",
      message: "",
      managedServer: null,
      managedCheck: null,
      managedLlamaEmbedding: false,
    });
  }

  function invalidateConnection(serverChanged = false) {
    const { provider, model, modelSource, baseUrl, newProviderId } = state;
    const { managedLlamaEmbedding, useApiKey } = state;
    // A typed draft can be retried after fixing a typo. Catalog choices belong to the old server.
    const resetChoice = serverChanged && modelSource !== "manual" && selectedProvider()?.type === getPreferredProvider();
    const connectionProviderChanged =
      loadedConnectionProvider !== getPreferredProvider();
    reset();
    preferConnectionProvider = connectionProviderChanged;
    if (connectionProviderChanged || managedLlamaEmbedding) return;
    Object.assign(state, { provider, baseUrl, newProviderId, useApiKey });
    if (!resetChoice) Object.assign(state, { model, modelSource });
  }

  function retainedEmbeddingProvider() {
    const configured = selectedProvider();
    if (configured) return configured.id;
    return isNewEmbeddingProviderChoice(state.provider, state.providers)
      ? state.provider
      : "";
  }

  function initialEmbeddingProvider(connectionProvider) {
    const retained = retainedEmbeddingProvider();
    if (retained) return retained;
    const saved = state.providers.find(
      (provider) => provider.id === state.status.providerId,
    );
    const preserveSavedProvider = saved && !preferConnectionProvider;
    if (preserveSavedProvider) return saved.id;
    const matching = state.providers.filter(
      (provider) => provider.type === connectionProvider,
    );
    const preferred =
      matching.find((provider) => provider.id === connectionProvider) ||
      matching[0];
    if (preferred) return preferred.id;
    // A chat provider that cannot embed gets no default: the operator chooses explicitly.
    const needsSeparateEmbeddingChoice = !isEmbeddingProviderType(connectionProvider);
    if (needsSeparateEmbeddingChoice) return saved?.id || "";
    return saved?.id || state.providers[0]?.id || "new:openai";
  }

  async function run(request, apply, failure, onFailure = () => {}, notify = onChange) {
    const revision = ++generation;
    const environment = getEnvironmentId();
    state.busy = true;
    state.error = "";
    clearSecret();
    notify();
    try {
      const payload = await request();
      if (!isCurrentEmbeddingOperation(revision, environment)) return false;
      apply(payload);
      return true;
    } catch (error) {
      if (!isCurrentEmbeddingOperation(revision, environment)) return false;
      onFailure(error?.payload);
      const message = textOf(error?.payload?.message, failure);
      state.error =
        error?.payload?.providerSaved === true
          ? `${message} The provider connection was saved; memory is unchanged.`
          : message;
      return false;
    } finally {
      if (isCurrentEmbeddingOperation(revision, environment)) {
        state.busy = false;
        clearSecret();
        notify();
      }
    }
  }

  async function load() {
    if (state.loaded || state.busy) return;
    const connectionProvider = getPreferredProvider();
    await run(
      async () => {
        const payload = await loadStatus();
        const managed = await loadManagedServer?.().catch(() => null);
        return { ...payload, managedServer: managed?.server ?? null };
      },
      (payload) => {
        state.status = payload.status || {};
        state.managedServer = payload.managedServer;
        state.providers = state.status.providers || [];
        const hasRetainedProvider = Boolean(retainedEmbeddingProvider());
        state.provider = initialEmbeddingProvider(connectionProvider);
        const savedModel = state.provider === state.status.providerId ? state.status.model : "";
        if (!hasRetainedProvider) Object.assign(state, { model: savedModel || "", modelSource: null });
        loadedConnectionProvider = connectionProvider;
        preferConnectionProvider = false;
        state.loaded = true;
      },
      "Could not load embedding options. Try again or set this up later.",
    );
  }

  function clearStaleManagedModel(server) {
    if (!state.managedLlamaEmbedding) return;
    const sameRevision = server.revision === state.managedServer?.revision;
    const sameModel = server.settings?.embedding?.alias === state.model;
    if (server.phase === "ready" && sameRevision && sameModel) return;
    resetEmbeddingProviderSelection(state, "new:llamacpp");
    state.baseUrl = defaultSetupProviderAddress("llamacpp");
  }

  function checkManagedEmbeddings() {
    if (!loadManagedServer || state.busy) return;
    const refreshFields = Boolean(state.managedLlamaEmbedding || state.error || apiKeyValue());
    const row = container.querySelector("[data-managed-embedding]");
    const document = container.ownerDocument;
    const restoreFocus = row?.contains?.(document?.activeElement);
    function notify() {
      if (!state.busy) {
        state.managedCheck = {
          time: new Date().toLocaleTimeString(),
          failed: Boolean(state.error),
        };
        state.error = "";
      }
      const needsForm = refreshFields || row !== container.querySelector("[data-managed-embedding]");
      if (needsForm || !row) onChange();
      else syncManagedEmbeddingCheck(row, state);
      if (state.busy || !restoreFocus) return;
      const active = document.activeElement;
      if (active !== document.body && active?.isConnected && !row.contains(active)) return;
      container.querySelector('[data-runtime-setup-action="embedding-refresh-managed"]')?.focus({ preventScroll: true });
    }
    state.managedCheck = { ...state.managedCheck, pending: true };
    void run(loadManagedServer, (payload) => {
      if (!payload?.server) throw new Error("Missing managed server status");
      clearStaleManagedModel(payload.server);
      state.managedServer = payload.server;
    }, "Managed server status is unavailable.", undefined, notify);
  }

  function discardMissingCatalogSelection() {
    if (state.modelSource !== "catalog") return;
    if (availableModels().includes(state.model)) return;
    state.model = "";
    state.modelSource = null;
  }

  function reconcileConnectionCatalog() {
    if (!usesLlamaConnectionCatalog(state, getPreferredProvider())) return;
    discardMissingCatalogSelection();
  }

  async function discover() {
    if (
      state.busy ||
      !selectedProvider() ||
      !canDiscoverEmbeddingModels(selectedProviderType())
    )
      return;
    state.models = [];
    state.message = "";
    await run(
      () => discoverModels(state.provider),
      (payload) => {
        Object.assign(state, describeEmbeddingModelDiscovery(payload.catalog));
        discardMissingCatalogSelection();
      },
      "Could not discover models. You can enter an embedding model ID manually.",
      discardMissingCatalogSelection,
    );
  }

  function apiKeyValue() {
    if (
      !embeddingProviderAcceptsCredential(
        selectedProviderType(),
        selectedProvider(),
      )
    )
      return "";
    return textOf(
      container.querySelector('[data-runtime-setup-field="embedding-key"]')
        ?.value,
    ).trim();
  }

  function canSubmit() {
    if (!state.loaded || state.busy) return false;
    if (!state.provider || !state.model.trim()) return false;
    return true;
  }

  function primaryLabel() {
    if (state.loaded && !state.provider) return "Choose a connection";
    if (state.loaded && !state.model.trim()) return "Select a model";
    return hasUnchangedEmbeddingSelection() && !apiKeyValue()
      ? "Continue"
      : "Test and save";
  }

  async function submit() {
    if (state.busy || !state.loaded) return;
    const hasEmbeddingProviderSelection = Boolean(state.provider);
    if (!hasEmbeddingProviderSelection) {
      state.error = "Choose an embedding provider, or skip this step for now.";
      onChange();
      return;
    }
    const apiKey = apiKeyValue();
    if (hasUnchangedEmbeddingSelection() && !apiKey) return onComplete();
    const model = validateRuntimeSetupModelId(state.model);
    if (!model.valid) {
      state.error = "Enter an embedding model ID, or skip this step for now.";
      onChange();
      return;
    }
    const input = selectedProvider()
      ? { providerId: state.provider, model: model.value }
      : { provider: selectedProviderType(), model: model.value };
    if (
      !selectedProvider() &&
      embeddingProviderHasAddress(selectedProviderType())
    ) {
      const address = validateRuntimeSetupBaseUrl(state.baseUrl);
      if (!address.valid) {
        state.error = address.message;
        onChange();
        return;
      }
      input.baseUrl = address.value;
    }
    if (state.provider === "new:llamacpp") {
      if (!isValidEmbeddingConnectionId(state.newProviderId)) {
        state.error =
          "Enter a connection ID starting with a letter, using letters, numbers, dots, underscores or hyphens.";
        onChange();
        return;
      }
      state.useApiKey = state.useApiKey || Boolean(apiKey);
      input.newProviderId = state.newProviderId;
      input.useApiKey = state.useApiKey;
    }
    if (apiKey) input.apiKey = apiKey;
    if (state.managedLlamaEmbedding) {
      input.managedLlamaEmbedding = true;
      input.managedLlamaRevision = state.managedServer?.revision;
    }
    const providerSelection = {
      type: selectedProviderType(),
      providerId: input.providerId,
      newProviderId: input.newProviderId,
    };
    let saved = false;
    try {
      saved = await run(
        () => saveEmbedding(input),
        (payload) => {
          if (payload.status?.enabled !== true)
            throw new Error("Embedding configuration unavailable");
          state.status = payload.status || {};
          state.providers = state.status.providers || state.providers;
          state.provider = state.status.providerId || state.provider;
          if (state.status.providerId) state.managedLlamaEmbedding = false;
          state.model = state.status.model || state.model;
          state.modelSource = null;
          state.message = "Embedding check passed. Memory is configured.";
        },
        "Embedding check failed. Check the provider, model and connection details, then try again.",
        (payload) =>
          applySavedEmbeddingProviderReceipt(state, payload, providerSelection),
      );
    } finally {
      delete input.apiKey;
    }
    if (saved) onComplete();
  }

  function input(field, value, fromCatalog = false) {
    if (state.busy) return;
    const leavesManagedSelection = state.managedLlamaEmbedding && ["embedding-model", "embedding-url", "embedding-key"].includes(field);
    if (leavesManagedSelection) { state.managedLlamaEmbedding = false; state.useApiKey = false; }
    if (field === "embedding-model") {
      state.model = value;
      state.modelSource = fromCatalog ? "catalog" : "manual";
      syncModelChoices(container, "embedding-choice", value);
    }
    if (field === "embedding-url") {
      if (state.baseUrl !== value) {
        clearSecret();
        state.useApiKey = false;
      }
      state.baseUrl = value;
    }
    if (field === "embedding-connection-id") {
      if (state.newProviderId !== value) state.useApiKey = false;
      state.newProviderId = value;
    }
    const action = container.querySelector(
      '.runtime-setup-action[type="submit"]',
    );
    if (action) {
      action.textContent = primaryLabel();
      action.disabled = !canSubmit();
    }
    if (leavesManagedSelection) onChange();
  }

  function change(field, value) {
    if (state.busy) return;
    if (field === "embedding-choice") {
      if (!availableModels().includes(value)) return;
      const manual = container.querySelector('[data-runtime-setup-field="embedding-model"]');
      if (manual) manual.value = value;
      input("embedding-model", value, true);
      return;
    }
    if (field !== "embedding-provider") return;
    clearSecret();
    resetEmbeddingProviderSelection(state, value);
    if (value.startsWith("new:"))
      state.baseUrl = defaultSetupProviderAddress(selectedProviderType());
    onChange();
  }

  function selectManagedModel() {
    if (state.busy || state.managedCheck?.failed) return;
    if (state.managedServer?.phase !== "ready") return;
    const model = state.managedServer.settings?.embedding;
    if (!model) return;
    clearSecret();
    resetEmbeddingProviderSelection(state, "new:llamacpp");
    state.model = model.alias;
    state.baseUrl = "http://127.0.0.1:" + model.port;
    state.useApiKey = true;
    state.managedLlamaEmbedding = true;
    onChange();
  }

  return {
    state,
    clearSecret,
    reset,
    invalidateConnection,
    reconcileConnectionCatalog,
    load,
    submit,
    canSubmit,
    input,
    change,
    markup: () =>
      renderEmbeddingSetup(state, selectedProviderType(), selectedProvider(), availableModels()),
    primaryLabel,
    click: (action) => {
      if (action === "embedding-refresh-managed") checkManagedEmbeddings();
      if (action === "embedding-managed") selectManagedModel();
      if (action === "embedding-discover") void discover();
      if (action === "embedding-reload") void load();
    },
  };
}
