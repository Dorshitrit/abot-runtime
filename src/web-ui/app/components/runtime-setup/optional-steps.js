import { createSetupTablesStep } from "./tables-step.js";
import { createEmbeddingSetupStep } from "./embedding.js";
import { createSetupPluginStep } from "./plugins.js";
import { createSystemHostConnectionManager } from "../system-host/manager.js";
import { hostSetupIsReady } from "../system-host/rendering.js";
import { isNativeWindowsLocalAccess } from "../system-host/native-windows-access.js";

/** Optional setup steps retain their owning services and never apply the Runtime. */
export function createSetupOptionalSteps({
  container,
  getEnvironmentId,
  getPreferredProvider,
  getConnectionModels,
  tablesClient,
  loadEmbeddingStatus,
  loadManagedServer,
  discoverEmbeddingModels,
  saveEmbedding,
  loadPlugins,
  toolSandboxClient,
  setPlugin,
  loadHostConnection,
  connectLocalHost,
  createHostPairing,
  requestHostStoreConnection,
  requestHostPermissions,
  downloadHostSetup,
  revokeHostConnection,
  onChange,
  goToStep,
}) {
  const embedding = createEmbeddingSetupStep({
    container,
    getEnvironmentId,
    getPreferredProvider,
    getConnectionModels,
    loadStatus: loadEmbeddingStatus,
    loadManagedServer,
    discoverModels: discoverEmbeddingModels,
    saveEmbedding,
    onChange,
    onComplete: () => {
      plugins.reset();
      goToStep(3);
    },
  });
  const plugins = createSetupPluginStep({
    container,
    getEnvironmentId,
    loadPlugins,
    toolSandboxClient,
    setPlugin,
    onChange,
  });
  const computer = loadHostConnection
    ? createSystemHostConnectionManager({
        macTabsId: "setup-mac-permissions",
        getEnvironmentId,
        loadConnection: loadHostConnection,
        connectLocal: connectLocalHost,
        createPairing: createHostPairing,
        requestStoreConnection: requestHostStoreConnection,
        requestPermissions: requestHostPermissions,
        downloadSetup: downloadHostSetup,
        revokeConnection: revokeHostConnection,
        onChange,
      })
    : null;
  const afterComputer = computer ? 5 : 4;
  const tablesStep = tablesClient ? afterComputer : -1;
  const readyStep = tablesClient ? afterComputer + 1 : afterComputer;
  const tables = tablesClient && createSetupTablesStep({
    container, client: tablesClient, getEnvironmentId, onChange, onComplete: () => goToStep(readyStep),
  });
  function freshComputerStatus() {
    if (!computer || computer.state.busy || computer.state.statusUnavailable) return null;
    return computer.state.snapshot;
  }
  function hasFreshComputerSetup() {
    const snapshot = freshComputerStatus();
    return isNativeWindowsLocalAccess(snapshot) || hostSetupIsReady(snapshot);
  }
  function canDeferPairing() {
    if (hasFreshComputerSetup()) return false;
    return freshComputerStatus()?.paired === false;
  }
  function projection(step) {
    const common = {
      busy: embedding.state.busy || plugins.state.busy || Boolean(tables?.state.busy),
      tablesStep,
      tablesSummary: step === readyStep ? tables?.summary() : "",
      content: "",
      canContinue: true,
      memory: embedding.state.status,
      plugins: plugins.state.snapshot,
      hasComputerStep: Boolean(computer),
      readyStep,
      computer: hasFreshComputerSetup() ? computer.state.snapshot : null,
      nativeWindowsAccess: isNativeWindowsLocalAccess(freshComputerStatus()),
      unpairedComputer: canDeferPairing(),
    };
    if (step === tablesStep)
      return {
        ...common, content: tables.markup(), canContinue: tables.canContinue(),
        primaryLabel: tables.primaryLabel(),
      };
    if (step === 2)
      return {
        ...common,
        content: embedding.markup(),
        canContinue: embedding.canSubmit(),
        primaryLabel: embedding.primaryLabel(),
      };
    if (step === 3)
      return {
        ...common,
        content: plugins.markup(embedding.state.status?.enabled === true),
        pluginReview: plugins.state.view === "review",
        pluginFooter: plugins.footer,
      };
    if (step === 4 && computer)
      return {
        ...common,
        content: `<div data-onboarding-computer>${computer.markup()}</div>`,
        canContinue: canContinueComputer(step),
      };
    return common;
  }
  function load(step) {
    computer?.setActive(step === 4);
    if (step === 2) void embedding.load();
    if (step === 3) void plugins.load();
    if (step === tablesStep) void tables.load();
  }
  function afterPaint(step, options) {
    if (step === 3) plugins.afterPaint(options);
    else plugins.hide();
    if (step === tablesStep || tables?.personalizing()) tables.afterPaint();
    if (step === 4 && computer)
      computer.mount(container.querySelector("[data-onboarding-computer]"));
  }
  function reset() {
    embedding.reset();
    plugins.reset();
    computer?.reset();
    tables?.reset();
  }
  function canContinueComputer(step) {
    if (step !== 4) return false;
    return hasFreshComputerSetup() || canDeferPairing();
  }
  return {
    embedding,
    plugins,
    afterComputer,
    tables,
    tablesStep,
    readyStep,
    projection,
    load,
    afterPaint,
    reset,
    canContinueComputer,
    hasComputerStep: Boolean(computer),
    hide() { plugins.hide(); computer?.setActive(false); },
    dispose() { plugins.hide(); computer?.dispose(); },
  };
}
