import { createEmbeddingCredentialStatus } from "./components/runtime-setup/embedding-credential-status.js";
import { createRuntimeSetupGuide } from "./components/runtime-setup-guide.js";
import { createBridgeSetupGuide } from "./components/runtime-setup/bridge-guide.js";
import { createRuntimeOnboardingController } from "./controllers/runtime-onboarding-controller.js";

export function createRuntimeOnboardingFeature({
  dom,
  shell,
  runtimeClient,
  selectedEnvironmentId,
  state,
  reloadModels,
  reloadCatalog,
  setMessageStatus,
  onStateChange,
  onFirstModelReady,
  onSetupApplied,
}) {
  const usesBridgeBackend = () => state.config?.backend === "bridge";
  let selectedGuide = null;
  let bindings = {};
  shell?.runtimeAvailabilityChanged(state.runtimeAvailability);

  function createConfiguredGuide() {
    const common = {
      container: dom.runtimeSetupGuide,
      conversationRegion: dom.messagesList,
      getEnvironmentId: selectedEnvironmentId,
    };
    if (usesBridgeBackend())
      return createBridgeSetupGuide({
        ...common,
        getSetupCommandMode: () => state.config.setupCommandMode,
      });
    const embedding = createEmbeddingCredentialStatus({
      runtimeClient,
      getEnvironmentId: selectedEnvironmentId,
    });
    return createRuntimeSetupGuide({
      ...common,
      tablesClient: runtimeClient.supportsTables?.() ? runtimeClient : undefined,
      chatgptClient: runtimeClient,
      managedLlamaClient: runtimeClient,
      onFirstModelReady,
      loadSetup: () => runtimeClient.getRuntimeSetup(),
      inspectConnection: (input) => runtimeClient.inspectModelConnection(input, selectedEnvironmentId()),
      openConfiguration: () => dom.modelsWorkspaceButton?.click(),
      saveSetup: (input) => runtimeClient.saveRuntimeSetup(input),
      async applySetup() {
        const environment = selectedEnvironmentId();
        const result = await runtimeClient.applyRuntimeConfiguration(environment);
        // Bootstrap may have read status before the first configuration existed.
        if (environment === selectedEnvironmentId() && result?.activation?.status === "ready") void onSetupApplied?.();
        return result;
      },
      loadEmbeddingStatus: embedding.loadStatus,
      discoverEmbeddingModels: (providerId) =>
        runtimeClient.discoverLongTermMemoryModels({
          environmentId: selectedEnvironmentId(),
          providerId,
        }),
      saveEmbedding: embedding.saveEmbedding,
      toolSandboxClient: runtimeClient,
      loadPlugins: () => runtimeClient.getRuntimePlugins(),
      setPlugin: (input, setupRevision) => runtimeClient.setRuntimePlugin(input, selectedEnvironmentId(), setupRevision),
      loadHostConnection: () => runtimeClient.getSystemHostConnection(),
      connectLocalHost: () => runtimeClient.connectLocalSystemHost(),
      createHostPairing: () => runtimeClient.createSystemHostPairing(),
      requestHostStoreConnection: () => runtimeClient.requestSystemHostStoreConnection(),
      requestHostPermissions: (input) => runtimeClient.requestSystemHostPermissions(input),
      downloadHostSetup: (platform) =>
        runtimeClient.downloadSystemHostSetup(platform),
      revokeHostConnection: () => runtimeClient.revokeSystemHostConnection(),
    });
  }

  // Bootstrap binds controls before /web-config supplies the backend identity.
  const guide = {
    bind(options = {}) {
      bindings = options;
      selectedGuide?.bind(options);
    },
    render(availability) {
      shell?.runtimeAvailabilityChanged(availability);
      const hasConfiguredBackend = ["runtime", "bridge"].includes(
        state.config?.backend,
      );
      if (!hasConfiguredBackend) {
        dom.runtimeSetupGuide.hidden = true;
        dom.messagesList.hidden = false;
        return;
      }
      if (!selectedGuide) {
        selectedGuide = createConfiguredGuide();
        selectedGuide.bind(bindings);
      }
      selectedGuide.render(availability);
    },
    clearSecret: () => selectedGuide?.clearSecret(),
    dispose: () => selectedGuide?.dispose(),
    focusAction: () => selectedGuide?.focusAction(),
  };
  const controller = createRuntimeOnboardingController({
    state,
    getEnvironmentId: selectedEnvironmentId,
    guide,
    reloadModels: () =>
      usesBridgeBackend() ? reloadCatalog() : reloadModels(),
    setMessageStatus,
    onStateChange,
  });
  return { guide, controller };
}
