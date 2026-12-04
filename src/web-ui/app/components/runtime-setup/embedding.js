import {
  embeddingProviderAcceptsCredential,
  embeddingProviderHasAddress,
  isEmbeddingProviderType,
  isNewEmbeddingProviderChoice,
  isValidEmbeddingConnectionId,
  suggestEmbeddingConnectionId,
} from "./embedding-provider-options.js";
import { applySavedEmbeddingProviderReceipt } from "./embedding-provider-receipt.js";
import { textOf } from "../../lib/text-format.js";
import { describeEmbeddingModelDiscovery } from "../../lib/embedding-model-discovery.js";
import { renderEmbeddingSetup } from "./embedding-rendering.js";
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
    });
  }

  function invalidateConnection() {
    const { provider, model, baseUrl, newProviderId } = state;
    const useApiKey = state.useApiKey && !state.managedLlamaEmbedding;
    const connectionProviderChanged =
      loadedConnectionProvider !== getPreferredProvider();
    reset();
    preferConnectionProvider = connectionProviderChanged;
    state.baseUrl = baseUrl;
    if (connectionProviderChanged) return;
    Object.assign(state, { provider, model, newProviderId, useApiKey });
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

  async function run(request, apply, failure, onFailure = () => {}) {
    const revision = ++generation;
    const environment = getEnvironmentId();
    state.busy = true;
    state.error = "";
    clearSecret();
    onChange();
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
        onChange();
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
        const restoreSavedModel =
          !hasRetainedProvider && state.provider === state.status.providerId;
        if (restoreSavedModel) state.model = state.status.model || "";
        loadedConnectionProvider = connectionProvider;
        preferConnectionProvider = false;
        state.loaded = true;
      },
      "Could not load embedding options. Try again or set this up later.",
    );
  }

  async function discover() {
    if (
      state.busy ||
      !selectedProvider() ||
      selectedProviderType() === "llamacpp"
    )
      return;
    await run(
      () => discoverModels(state.provider),
      (payload) => {
        Object.assign(state, describeEmbeddingModelDiscovery(payload.catalog));
      },
      "Could not discover models. You can enter an embedding model ID manually.",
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

  function primaryLabel() {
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

  function input(field, value) {
    if (state.busy) return;
    const leavesManagedSelection = state.managedLlamaEmbedding && ["embedding-model", "embedding-url", "embedding-key"].includes(field);
    if (leavesManagedSelection) { state.managedLlamaEmbedding = false; state.useApiKey = false; }
    if (field === "embedding-model") state.model = value;
    if (field === "embedding-url") {
      if (state.baseUrl !== value) state.useApiKey = false;
      state.baseUrl = value;
    }
    if (field === "embedding-connection-id") {
      if (state.newProviderId !== value) state.useApiKey = false;
      state.newProviderId = value;
    }
    const action = container.querySelector(
      '.runtime-setup-action[type="submit"]',
    );
    if (action) action.textContent = primaryLabel();
    if (leavesManagedSelection) onChange();
  }

  function change(field, value) {
    if (state.busy || field !== "embedding-provider") return;
    clearSecret();
    state.provider = value;
    state.managedLlamaEmbedding = false;
    state.useApiKey = false;
    if (value.startsWith("new:"))
      state.baseUrl = defaultSetupProviderAddress(selectedProviderType());
    if (value === "new:llamacpp")
      state.newProviderId = suggestEmbeddingConnectionId(state.providers);
    state.models = [];
    state.message = "";
    state.error = "";
    onChange();
  }

  return {
    state,
    clearSecret,
    reset,
    invalidateConnection,
    load,
    submit,
    input,
    change,
    markup: () =>
      renderEmbeddingSetup(state, selectedProviderType(), selectedProvider()),
    primaryLabel,
    click: (action) => {
      if (action === "embedding-refresh-managed" && loadManagedServer && !state.busy)
        void run(loadManagedServer, payload => {
          state.managedServer = payload.server;
          if (state.managedLlamaEmbedding) state.useApiKey = false;
          state.managedLlamaEmbedding = false;
        }, "Managed server status is unavailable.");
      if (action === "embedding-managed" && !state.busy && state.managedServer?.phase === "ready" && state.managedServer.settings?.embedding) {
        const model = state.managedServer.settings.embedding;
        clearSecret();
        Object.assign(state, { provider: "new:llamacpp", model: model.alias, baseUrl: "http://127.0.0.1:" + model.port,
          newProviderId: suggestEmbeddingConnectionId(state.providers), useApiKey: true, managedLlamaEmbedding: true, error: "" });
        onChange();
      }
      if (action === "embedding-discover") void discover();
      if (action === "embedding-reload") void load();
    },
  };
}
