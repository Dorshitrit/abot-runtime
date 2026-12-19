import {
  configuredRouteEnvironment,
  readWorkspaceRoute,
  workspaceRouteUrl,
} from "../lib/workspace-route.js";
import { configurationCategoryForWorkspace } from "../lib/configuration-pages.js";

export function createWorkspaceRouteController({
  viewport = window,
  shell,
  configuration,
  selection,
  getEnvironmentId,
  getSessionId,
  changeEnvironment,
  isEnvironmentChanging = () => false,
  loadSessions,
  openSession,
  restoreLastSession,
  schedules,
  automations,
  agents,
}) {
  let initialRoute = readWorkspaceRoute(viewport.location);
  let pendingInitialHistory = null;
  let ready = false;
  let applying = false;
  let syncQueued = false;
  let bound = false;
  let historyIndex = existingWorkspaceHistoryIndex(viewport.history.state);
  let acceptedUrl = "";
  let restoreQueue = Promise.resolve();

  function currentRoute() {
    return {
      workspace: shell.activeWorkspace(),
      environment: getEnvironmentId(),
      session: getSessionId(),
      automationRun: automations?.chatRunId() || "",
      category: configurationCategoryForWorkspace(shell.activeWorkspace()),
      tab: shell.activeWorkspace() === "plugins" ? configuration.activePluginTab?.() || "installed" : shell.activeOperationsTab(),
      job: schedules.selectedJobId(),
      automation: automations?.selectedAutomationId() || "",
      run: automations?.selectedRunId() || "",
      agent: agents?.selectedId() || "",
    };
  }

  function replaceCurrentUrl() {
    acceptedUrl = workspaceRouteUrl(currentRoute());
    viewport.history.replaceState(
      { ...viewport.history.state, abotWorkspaceIndex: historyIndex },
      "",
      acceptedUrl,
    );
  }

  function sync({ replace = false } = {}) {
    if (!ready) return;
    if (applying) return;
    if (syncQueued) return;
    if (isEnvironmentChanging()) return;
    syncQueued = true;
    queueMicrotask(() => {
      syncQueued = false;
      if (!ready) return;
      if (applying) return;
      if (isEnvironmentChanging()) return;
      const nextUrl = workspaceRouteUrl(currentRoute());
      if (nextUrl === acceptedUrl) return;
      if (replace) {
        replaceCurrentUrl();
        return;
      }
      historyIndex += 1;
      acceptedUrl = nextUrl;
      viewport.history.pushState(
        { abotWorkspaceIndex: historyIndex },
        "",
        nextUrl,
      );
    });
  }

  function bootstrapEnvironment(options, saved, fallback) {
    const canOpenTarget = !initialRoute.agent || routeBackendIsAvailable(initialRoute);
    if (canOpenTarget && configuredRouteEnvironment(initialRoute.environment, options))
      return initialRoute.environment;
    if (configuredRouteEnvironment(saved, options)) return saved;
    return fallback;
  }

  function routeEnvironmentIsAvailable(route) {
    if (!route.environment) return true;
    return configuredRouteEnvironment(
      route.environment,
      selection.environmentOptions(),
    );
  }

  function routeWorkspaceIsAvailable(route) {
    if (route.agent && shell.isInitialSetup?.()) return false;
    return shell.isWorkspaceAvailable(route.workspace);
  }

  function routeBackendIsAvailable(route) {
    if (route.agent && !agents?.supportsAgents?.()) return false;
    if (route.workspace === "automations") return automations.isWorkspaceAvailable(route.workspace);
    if (route.workspace === "chat" && route.automationRun)
      return automations?.isWorkspaceAvailable("automations") === true;
    return shell.isWorkspaceSupportedByBackend(route.workspace);
  }

  function routeNavigationRevisions() {
    return {
      shell: shell.navigationRevision(),
      shellRequest: shell.navigationRequestRevision?.() || 0,
      configuration: configuration.navigationRevision(),
      schedules: schedules.navigationRevision(),
      automations: automations?.navigationRevision() || 0,
    };
  }

  function hasCurrentRouteNavigation(revisions) {
    if (shell.navigationRevision() !== revisions.shell) return false;
    if ((shell.navigationRequestRevision?.() || 0) !== revisions.shellRequest) return false;
    if (configuration.navigationRevision() !== revisions.configuration)
      return false;
    if (schedules.navigationRevision() !== revisions.schedules) return false;
    return (automations?.navigationRevision() || 0) === revisions.automations;
  }

  async function restoreSession(
    route,
    initial,
    environmentId,
    routeActivationIsCurrent,
    commitLinkedConversationRoute,
    reloadSessionList,
  ) {
    if (route.workspace === "chat" && route.automationRun) return true;
    if (!routeCarriesConversation(route)) {
      // Restore the chat sidebar independently when the initial destination is a local Space.
      if (initial && route.workspace === "spaces") void restoreLastSession().catch(() => {});
      else if (initial) await restoreLastSession();
      return true;
    }
    if (route.session === getSessionId()) return true;
    if (reloadSessionList) await loadSessions();
    if (!routeActivationIsCurrent()) return false;
    if (environmentId !== getEnvironmentId()) return false;
    let routeCommitted = false;
    try {
      await openSession(route.session, {
        isRouteCurrent: routeActivationIsCurrent,
        commitRouteNavigation: () => {
          routeCommitted = commitLinkedConversationRoute();
          return routeCommitted;
        },
      });
    } catch (error) {
      if (error.code !== "session_not_found") throw error;
      if (!routeActivationIsCurrent()) return false;
      shell.showToast("This conversation is unavailable in the selected environment.", "failed");
      return false;
    }
    if (!routeCommitted) return false;
    if (!routeActivationIsCurrent()) return false;
    if (environmentId !== getEnvironmentId()) return false;
    return getSessionId() === route.session;
  }

  async function applyRoute(route, { initial = false } = {}) {
    const navigationRevisions = routeNavigationRevisions();
    const preparedRouteChange = await automations?.prepareRouteChange?.(route);
    if (preparedRouteChange === false || preparedRouteChange === null) return false;
    if (!hasCurrentRouteNavigation(navigationRevisions)) return false;
    if (!routeEnvironmentIsAvailable(route)) {
      shell.showToast("This environment is no longer available.", "failed");
      return false;
    }
    if (!routeBackendIsAvailable(route)) {
      shell.showToast("This workspace is unavailable with the current backend.", "failed");
      return false;
    }
    let routeChangeCommitted = false;
    const environmentChanged = routeChangesEnvironment(route, getEnvironmentId());
    if (environmentChanged) {
      const commitRouteChange = () => {
        if (preparedRouteChange?.canCommit?.() === false) return false;
        if (typeof preparedRouteChange === "function" && preparedRouteChange() === false) return false;
        routeChangeCommitted = true;
        return true;
      };
      commitRouteChange.canCommit = () => hasCurrentRouteNavigation(navigationRevisions) &&
        preparedRouteChange?.canCommit?.() !== false;
      const options = { restoreSession: false, commitEnvironmentOptions: commitRouteChange };
      if (!await changeEnvironment(route.environment, options)) return false;
      if (shell.navigationRevision() !== navigationRevisions.shell) return false;
      if ((shell.navigationRequestRevision?.() || 0) !== navigationRevisions.shellRequest) return false;
      Object.assign(navigationRevisions, routeNavigationRevisions());
    }
    if (!hasCurrentRouteNavigation(navigationRevisions)) return false;
    if (!routeWorkspaceIsAvailable(route)) {
      shell.showToast(
        shell.workspaceUnavailableMessage?.() || "This workspace is unavailable with the current backend.",
        "failed",
      );
      return false;
    }
    const environmentId = getEnvironmentId();
    const activate = await shell.prepareWorkspaceActivation(route.workspace, {
      focus: false,
    });
    if (!activate) return false;
    if (activate.canCommit?.() === false) return false;
    navigationRevisions.shellRequest = shell.navigationRequestRevision?.() || 0;
    if (!hasCurrentRouteNavigation(navigationRevisions)) return false;
    if (environmentId !== getEnvironmentId()) return false;
    let linkedConversationActivated = false;
    function routeActivationIsCurrent() {
      if (!hasCurrentRouteNavigation(navigationRevisions)) return false;
      if (!routeChangeCommitted && preparedRouteChange?.canCommit?.() === false) return false;
      if (environmentId !== getEnvironmentId()) return false;
      return !initialRouteWasSuperseded(initial, pendingInitialHistory);
    }
    function commitLinkedConversationRoute() {
      if (!routeActivationIsCurrent()) return false;
      if (activate.canCommit?.() === false) return false;
      if (!routeChangeCommitted && typeof preparedRouteChange === "function" && preparedRouteChange() === false) return false;
      routeChangeCommitted = true;
      if (!activate()) return false;
      navigationRevisions.shell = shell.navigationRevision();
      linkedConversationActivated = true;
      return true;
    }
    if (
      !(await restoreSession(
        route,
        initial,
        environmentId,
        routeActivationIsCurrent,
        commitLinkedConversationRoute,
        shouldReloadRouteSessionList(initial, environmentChanged, shell.activeWorkspace()),
      ))
    )
      return false;
    if (!routeActivationIsCurrent()) return false;
    if (!linkedConversationActivated && !commitLinkedConversationRoute()) return false;
    const category = configurationCategoryForWorkspace(route.workspace);
    if (category) {
      if (configuration.activateCategory(category) === false)
        return false;
    }
    if (route.workspace === "config") {
      shell.activateOperationsTab(route.tab || "runtime");
    }
    if (route.workspace === "plugins") {
      return configuration.openPluginRoute?.(route) ?? true;
    }
    if (route.workspace === "schedules") {
      return await schedules.openJob(route.job || "");
    }
    if (routeTargetsAgentWindow(route, initial))
      return agents.openRoute(route.agent || "");
    if (route.workspace === "automations") {
      return await automations.openRoute(route.automation || "", route.run || "");
    }
    if (route.workspace === "chat") {
      return await automations?.openChatRun(route.automationRun || "") ?? true;
    }
    return true;
  }

  function routeTargetsAgentWindow(route, initial) {
    if (route.workspace !== "home") return false;
    if (route.agent) return true;
    // Back to plain Home should also dismiss open windows.
    return !initial && Boolean(agents?.selectedId());
  }

  async function restoreInitial() {
    applying = true;
    const requestedHistory = pendingInitialHistory;
    pendingInitialHistory = null;
    if (Number.isInteger(requestedHistory?.targetIndex))
      historyIndex = requestedHistory.targetIndex;
    try {
      const route = { ...initialRoute };
      if (!route.environment && route.workspace !== "spaces") route.environment = getEnvironmentId();
      // An unknown environment must never resolve a same-named session elsewhere.
      if (!routeEnvironmentIsAvailable(route)) {
        route.environment = getEnvironmentId();
        route.agent = "";
        route.session = "";
        route.job = "";
        route.automation = "";
        route.run = "";
        route.pluginSource = "";
        route.pluginRef = "";
        route.pluginPath = "";
      }
      await applyRoute(route, { initial: true });
    } catch (error) {
      shell.showToast(
        error instanceof Error ? error.message : String(error),
        "failed",
      );
    } finally {
      applying = false;
      ready = true;
      replaceCurrentUrl();
    }
    const pending = pendingInitialHistory;
    pendingInitialHistory = null;
    if (pending) await restoreHistory(pending.route, pending.targetIndex);
  }

  function restoreHistoryUrl(targetIndex) {
    if (canReturnToAcceptedHistoryEntry(targetIndex, historyIndex)) {
      viewport.history.go(historyIndex - targetIndex);
      return;
    }
    replaceCurrentUrl();
  }

  async function restoreHistory(route, targetIndex) {
    if (workspaceRouteUrl(route) === acceptedUrl) {
      if (Number.isInteger(targetIndex)) historyIndex = targetIndex;
      return;
    }
    applying = true;
    let accepted = false;
    try {
      accepted = await applyRoute(route);
    } catch (error) {
      shell.showToast(
        error instanceof Error ? error.message : String(error),
        "failed",
      );
    } finally {
      applying = false;
    }
    if (isEnvironmentChanging()) return;
    if (!accepted) {
      const unchanged = workspaceRouteUrl(currentRoute()) === acceptedUrl;
      if (unchanged) {
        restoreHistoryUrl(targetIndex);
        return;
      }
    }
    if (Number.isInteger(targetIndex)) historyIndex = targetIndex;
    replaceCurrentUrl();
  }

  function bind() {
    if (bound) return;
    bound = true;
    viewport.addEventListener("popstate", (event) => {
      const route = readWorkspaceRoute(viewport.location);
      const targetIndex = event.state?.abotWorkspaceIndex;
      if (!ready) {
        initialRoute = route;
        pendingInitialHistory = { route, targetIndex };
        return;
      }
      restoreQueue = restoreQueue.then(() =>
        restoreHistory(route, targetIndex),
      );
    });
  }

  return { bind, bootstrapEnvironment, restoreInitial, sync };
}

function canReturnToAcceptedHistoryEntry(targetIndex, currentIndex) {
  if (!Number.isInteger(targetIndex)) return false;
  return targetIndex !== currentIndex;
}

function routeCarriesConversation(route) {
  if (route.workspace !== "chat") return false;
  if (route.automationRun) return false;
  return Boolean(route.session);
}

function existingWorkspaceHistoryIndex(state) {
  if (!Number.isInteger(state?.abotWorkspaceIndex)) return 0;
  return state.abotWorkspaceIndex;
}

function routeChangesEnvironment(route, selectedEnvironment) {
  if (!route.environment) return false;
  return route.environment !== selectedEnvironment;
}

function initialRouteWasSuperseded(initial, pendingHistory) {
  if (!initial) return false;
  return Boolean(pendingHistory);
}

function shouldReloadRouteSessionList(initial, environmentChanged, currentWorkspace) {
  if (initial) return true;
  if (environmentChanged) return true;
  return currentWorkspace !== "chat";
}
