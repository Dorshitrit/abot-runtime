import { createEventRefresh } from "../lib/event-refresh.js";
import { readPersonalPreferences } from "../lib/personal-preferences.js";
import { dashboardRefreshResources } from "../lib/workspace-change.js";

export function createDashboardController({
  client,
  getEnvironmentId,
  getSessions,
  loadSessions,
  render,
  isRuntimeReady = () => true,
  isVisible = () => document.visibilityState === "visible",
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  approvalData,
  resourceData,
}) {
  const state = {
    runs: [],
    loadingActivity: true,
    activityError: "",
    loadingSessions: true,
    sessionsError: "",
    activeAutomations: [],
    automationStatusUnavailable: false,
  };
  let active = false;
  let ready = false;
  let runtimeReady = isRuntimeReady();
  let environmentId = "";
  let sessionsEnvironmentId = "";
  let revision = 0;
  let automationRevision = 0;
  let greetingRevision = 0;
  let greeting;
  const pendingResources = new Set();
  const eventRefresh = createEventRefresh({
    canRefresh,
    refresh: readPendingResources,
    setTimer,
    clearTimer,
  });
  let activitySettled = false;

  function snapshot() {
    const sessions =
      sessionsEnvironmentId === getEnvironmentId() ? getSessions() : [];
    return {
      ...state,
      sessions,
      personalPreferences: greeting?.environment === getEnvironmentId() ? greeting?.values : undefined,
      environmentId: getEnvironmentId(),
      supportsSchedules: client.supportsSchedules(),
      ...approvalData?.snapshot(),
      ...resourceData?.snapshot(),
    };
  }
  const publish = () => render(snapshot());
  function hasCurrentActivityRead(readRevision, readEnvironmentId) {
    if (readRevision !== revision) return false;
    return readEnvironmentId === getEnvironmentId();
  }
  function hasCurrentAutomationRead(readRevision, readEnvironmentId) {
    if (readRevision !== automationRevision) return false;
    return readEnvironmentId === getEnvironmentId();
  }
  function hasActiveAutomationRun(item) {
    if (!item.latestRunId) return false;
    return ["pending", "running", "stopping"].includes(item.latestRunStatus);
  }
  function canRefresh() {
    if (!isRuntimeReady()) return false;
    if (!ready) return false;
    if (!active) return false;
    return isVisible();
  }
  function cancelRefresh() {
    eventRefresh.cancel();
    pendingResources.clear();
  }
  async function refreshActivity() {
    const readEnvironmentId = getEnvironmentId();
    const readRevision = ++revision;
    const environmentChanged = environmentId !== readEnvironmentId;
    environmentId = readEnvironmentId;
    if (environmentChanged) {
      state.runs = [];
      activitySettled = false;
      state.activityError = "";
    }
    state.loadingActivity = !activitySettled;
    publish();
    if (!client.supportsSchedules()) {
      state.runs = [];
      state.loadingActivity = false;
      activitySettled = true;
      state.activityError = "";
      publish();
      return;
    }
    try {
      const result = await client.listRecentScheduleRuns(readEnvironmentId, {
        limit: 8,
      });
      if (!hasCurrentActivityRead(readRevision, readEnvironmentId)) return;
      state.runs = result.runs || [];
      state.activityError = "";
    } catch (error) {
      if (!hasCurrentActivityRead(readRevision, readEnvironmentId)) return;
      state.activityError =
        error instanceof Error ? error.message : String(error);
    } finally {
      if (hasCurrentActivityRead(readRevision, readEnvironmentId)) {
        state.loadingActivity = false;
        activitySettled = true;
        publish();
      }
    }
  }
  async function refreshAutomations() {
    const readEnvironmentId = getEnvironmentId();
    const readRevision = ++automationRevision;
    if (!client.supportsAutomations?.()) {
      state.activeAutomations = [];
      state.automationStatusUnavailable = false;
      publish();
      return;
    }
    try {
      const result = await client.listAutomations(readEnvironmentId);
      if (!hasCurrentAutomationRead(readRevision, readEnvironmentId)) return;
      state.activeAutomations = (result.automations || []).filter(hasActiveAutomationRun);
      state.automationStatusUnavailable = false;
    } catch {
      if (!hasCurrentAutomationRead(readRevision, readEnvironmentId)) return;
      state.automationStatusUnavailable = true;
    }
    publish();
  }
  async function refreshGreeting() {
    const environment = getEnvironmentId();
    const read = ++greetingRevision;
    const values = await readPersonalPreferences(client, environment);
    if (read !== greetingRevision || environment !== getEnvironmentId() || !canRefresh()) return;
    greeting = { environment, values };
    publish();
  }
  async function readPendingResources() {
    const resources = [...pendingResources];
    pendingResources.clear();
    const readers = {
      greeting: refreshGreeting,
      sessions: loadSessions,
      activity: refreshActivity,
      automations: refreshAutomations,
      approvals: () => approvalData?.refresh(),
      "information-basket": () => resourceData?.refresh(),
    };
    await Promise.allSettled(resources.map((resource) => readers[resource]()));
  }
  function refresh() {
    if (!canRefresh()) return Promise.resolve();
    if (client.supportsTables?.()) pendingResources.add("greeting");
    for (const resource of ["sessions", "activity", "automations", "approvals", "information-basket"])
      pendingResources.add(resource);
    return eventRefresh.run();
  }
  function handleRealtime(message) {
    if (!canRefresh()) return;
    const resources = dashboardRefreshResources(message, getEnvironmentId());
    if (!resources.length) return;
    for (const resource of resources) pendingResources.add(resource);
    eventRefresh.schedule();
  }
  return {
    snapshot,
    publish,
    refresh,
    handleRealtime,
    runtimeAvailabilityChanged() {
      const available = isRuntimeReady();
      if (runtimeReady === available) {
        publish();
        return;
      }
      runtimeReady = available;
      greeting = undefined;
      greetingRevision++;
      revision += 1;
      automationRevision += 1;
      if (!available) approvalData?.invalidate();
      if (!available) resourceData?.invalidate();
      cancelRefresh();
      state.activityError = "";
      state.sessionsError = "";
      if (!available) {
        state.activeAutomations = [];
        state.automationStatusUnavailable = false;
      }
      publish();
      if (available) void refresh();
    },
    setReady() {
      ready = true;
      void refresh();
    },
    setActive(value) {
      const entering = value && !active;
      active = value;
      if (!active) resourceData?.closePicker();
      cancelRefresh();
      if (entering) void refresh();
    },
    sessionsChanged(status = {}) {
      if (status.environmentId && status.environmentId !== getEnvironmentId())
        return;
      if (status.status === "ready") sessionsEnvironmentId = getEnvironmentId();
      state.loadingSessions =
        status.status === "loading" &&
        sessionsEnvironmentId !== getEnvironmentId();
      if (status.status !== "loading") state.sessionsError = status.error || "";
      publish();
    },
    environmentChanged() {
      cancelRefresh();
      greeting = undefined;
      greetingRevision++;
      revision += 1;
      automationRevision += 1;
      approvalData?.invalidate();
      resourceData?.invalidate();
      sessionsEnvironmentId = "";
      activitySettled = false;
      Object.assign(state, {
        runs: [],
        activityError: "",
        sessionsError: "",
        loadingActivity: true,
        loadingSessions: true,
        activeAutomations: [],
        automationStatusUnavailable: false,
      });
      publish();
      void refresh();
    },
    visibilityChanged() {
      cancelRefresh();
      if (!isVisible()) resourceData?.closePicker();
      if (canRefresh()) void refresh();
    },
  };
}
