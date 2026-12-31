import { createSocketConnectionFeature } from "./components/socket-connection/feature.js";
import { createManagedServerHome } from "./components/managed-llama-server/home.js";
import { createSandboxHome } from "./components/home-connections/sandbox.js";
import { mountBundledPluginHome } from "./components/dashboard/plugin-home.js";
import { createWorkspaceConversationOpener } from "./controllers/workspace-conversation-opener.js";
import { createDashboardWorkspace } from "./components/dashboard/workspace.js";
import { createDashboardResourcesController } from "./controllers/dashboard-resources-controller.js";
import { createDashboardController } from "./controllers/dashboard-controller.js";
import { createDashboardApprovalsController } from "./controllers/dashboard-approvals-controller.js";
import { dashboardJobInitialValues } from "./lib/dashboard-job-templates.js";
import { filterSessionsByArchiveState } from "./lib/session-archive-visibility.js";

export function createDashboardFeature({
  dom,
  state,
  preferences,
  client,
  shell,
  schedules,
  selectedEnvironmentId,
  loadSessions,
  openSession,
  focusSandboxSettings,
  isComposerAvailable,
  passiveLearning,
}) {
  const openConversation = createWorkspaceConversationOpener({ state, shell, openSession });
  let view;
  let controller;
  let environmentRevision = 0;
  function canManageHomeResources() {
    if (!isComposerAvailable()) return false;
    if (shell.activeWorkspace() !== "home") return false;
    return document.visibilityState !== "hidden";
  }
  async function openSandboxSettings(environment) {
    const revision = environmentRevision;
    const currentEnvironment = () => revision === environmentRevision && environment === selectedEnvironmentId() &&
      !state.environmentChangePending && isComposerAvailable();
    if (!canManageHomeResources() || !currentEnvironment()) return;
    const activate = await shell.prepareWorkspaceActivation("plugins", { focus: false });
    if (!activate || !canManageHomeResources() || !currentEnvironment() || !activate()) return;
    const destinationRevision = shell.navigationRevision();
    focusSandboxSettings(() => currentEnvironment() && shell.activeWorkspace() === "plugins" &&
      shell.navigationRevision() === destinationRevision);
  }
  const resources = createDashboardResourcesController({
    client, getEnvironmentId: selectedEnvironmentId,
    render: () => controller?.publish(), isInteractive: canManageHomeResources,
    notify: (message) => shell.showToast(message, "success"),
  });
  async function handleResourceAction(action, sourceId, expectedRevision) {
    if (!canManageHomeResources()) return false;
    if (action === "refresh") return resources.refresh();
    if (action === "reindex") return resources.reindex(sourceId, expectedRevision);
    if (action === "relink") {
      view.compactWidgets.close();
      return resources.relink(sourceId, expectedRevision);
    }
    if (!["resources", "settings", "review"].includes(action)) return false;
    view.compactWidgets.close({ restoreFocus: false });
    return shell.activateWorkspace("resources");
  }
  const approvals = createDashboardApprovalsController({
    client,
    getEnvironmentId: selectedEnvironmentId,
    render: () => controller?.publish(),
  });
  controller = createDashboardController({
    client,
    getEnvironmentId: selectedEnvironmentId,
    getSessions: () => state.sessions,
    loadSessions,
    isRuntimeReady: isComposerAvailable,
    approvalData: approvals,
    resourceData: resources,
    render: (snapshot) => {
      const sessions = filterSessionsByArchiveState(snapshot.sessions,
        preferences?.loadSessionSidebar?.(selectedEnvironmentId())?.archivedSessionIds);
      view?.render({ ...snapshot, sessions, sessionOverview: state.sessionOverview, composerAvailable: isComposerAvailable() });
    },
  });
  view = createDashboardWorkspace({
    root: dom.homeDashboardRoot,
    passiveLearning,
    actions: {
      resourceAction: handleResourceAction,
      resourcePicker: resources.picker,
      createJob: (templateId) =>
        schedules.createJob(
          dashboardJobInitialValues(templateId, dom.modelSelect.value),
        ),
      continueConversation: () => shell.setSessionsDrawerOpen(true),
      openJobs: () => shell.activateWorkspace("schedules"),
      refresh: controller.refresh,
      decideApproval: approvals.submit,
      openConversation: async (sessionId, requestId) => {
        try {
          if (!await openConversation(sessionId, { page: { targetRequestId: requestId } })) return;
          if (state.currentSessionId !== sessionId) return;
          if (!requestId) return;
          requestAnimationFrame(() => {
            const message = [
              ...dom.messagesList.querySelectorAll("[data-request-id]"),
            ].find((node) => node.dataset.requestId === requestId);
            message?.scrollIntoView({ block: "center", behavior: "smooth" });
          });
        } catch (error) {
          shell.showToast(
            error instanceof Error ? error.message : String(error),
            "failed",
          );
        }
      },
    },
  });
  const homeServiceOptions = { client, getEnvironmentId: selectedEnvironmentId,
    supported: () => state.config?.backend === "runtime", ready: isComposerAvailable };
  const socket = view.socketHost && createSocketConnectionFeature({ ...homeServiceOptions, panel: view.socketHost });
  const services = [
    socket,
    view.gmailHost && mountBundledPluginHome({ ...homeServiceOptions, overview: view.gmailHost,
      getApiBase: () => state.config?.apiBasePath || "/web-api", load: () => import("/plugin-home/gmail/feature.js") }),
    view.calendarHost && mountBundledPluginHome({ ...homeServiceOptions, overview: view.calendarHost,
      getApiBase: () => state.config?.apiBasePath || "/web-api", load: () => import("/plugin-home/google-calendar/home-ui/feature.js") }),
    view.llamaHost && createManagedServerHome({ ...homeServiceOptions, panel: view.llamaHost,
      getChatProfile() {
        const selected = dom.modelSelect.selectedOptions?.[0];
        if (!selected || selected.dataset.recordedRun === "true" || state.environmentChangePending) return "";
        const profile = state.modelProfiles?.find(profile => profile.id === selected.value);
        return profile?.provider === "llamacpp" ? selected.textContent : "";
      },
    }),
    view.sandboxHost && createSandboxHome({ ...homeServiceOptions, panel: view.sandboxHost, openSettings: openSandboxSettings }),
  ].filter(Boolean);
  controller.publish();
  document.addEventListener("visibilitychange", controller.visibilityChanged);
  return {
    ...controller,
    compactWidgets: view.compactWidgets,
    setReady() { controller.setReady(); services.forEach(service => service.sync()); },
    offerSocketSetup: (environment) => homeServiceOptions.supported() ? socket?.offerSetup(environment) : undefined,
    runtimeAvailabilityChanged() { controller.runtimeAvailabilityChanged(); services.forEach(service => service.sync()); },
    setActive(value) {
      view.compactWidgets.setWorkspace(value ? "home" : "other");
      controller.setActive(value);
      services.forEach(service => service.setActive(value));
    },
    environmentChanged() {
      environmentRevision++;
      view.compactWidgets.close({ restoreFocus: false });
      controller.environmentChanged();
      services.forEach(service => service.sync());
    },
    composerHost: view.composerHost,
    setupHost: view.setupHost,
  };
}
