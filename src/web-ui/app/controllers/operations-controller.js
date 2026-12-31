import { createRuntimeMaintenanceFeature } from "../runtime-maintenance-feature.js";
import { escapeHtml } from "../lib/text-format.js";
import { projectOperationsSummary } from "../components/operations-summary.js";
import { logDescription, renderRuntimeStatus, renderSystemHealth } from "../components/operations-presentation.js";

export { formatDurationMs, latestHealthEvent } from "../components/operations-summary.js";

export function createOperationsController({ dom, client, getEnvironmentId = () => undefined, onSummaryChange = () => {}, onSessionsReset }) {
  const maintenance = createRuntimeMaintenanceFeature({ root: dom.runtimeMaintenance, client, getEnvironmentId, onSessionsReset,
    onLogsReset: () => controller.loadRuntimeLogs() });
  let statusRevision = 0;
  let logsRevision = 0;
  let healthRevision = 0;
  let displayedEnvironment = getEnvironmentId();
  const reads = { runtime: { phase: "idle" }, logs: { phase: "idle" }, health: { phase: "idle" } };
  function updateSummaryRead(tab, read) {
    reads[tab] = read;
    onSummaryChange();
  }
  function isCurrentOperationsRead(environmentId, revision, currentRevision) {
    if (environmentId !== getEnvironmentId()) return false;
    return revision === currentRevision;
  }
  function isCurrentHealthRead(revision) {
    return revision === healthRevision;
  }
  const controller = {
    setCompanionResetHandler: maintenance.setCompanionResetHandler,
    observeRealtimeMessage: maintenance.observeRealtimeMessage,
    summary(tab) {
      return projectOperationsSummary(tab, reads, getEnvironmentId());
    },
    environmentChanged() {
      maintenance.environmentChanged();
      const environmentId = getEnvironmentId();
      if (displayedEnvironment === environmentId) return;
      displayedEnvironment = environmentId;
      void controller.loadRuntimeStatus();
      void controller.loadRuntimeLogs();
    },
    async loadRuntimeStatus() {
      maintenance.environmentChanged();
      const environmentId = getEnvironmentId();
      const revision = ++statusRevision;
      if (dom.operationsEnvironment) {
        dom.operationsEnvironment.textContent = environmentId || "Current environment";
        dom.operationsEnvironment.title = dom.operationsEnvironment.textContent;
      }
      dom.runtimeStatus.textContent = "Loading…";
      updateSummaryRead("runtime", { phase: "loading", environmentId });
      try {
        const payload = await client.getRuntimeStatus(environmentId);
        if (!isCurrentOperationsRead(environmentId, revision, statusRevision)) return;
        dom.runtimeStatus.innerHTML = renderRuntimeStatus(payload);
        updateSummaryRead("runtime", { phase: "ready", environmentId, payload });
      } catch (error) {
        if (!isCurrentOperationsRead(environmentId, revision, statusRevision)) return;
        dom.runtimeStatus.innerHTML = `<span class="error-text">${escapeHtml(
          error instanceof Error ? error.message : String(error),
        )}</span>`;
        updateSummaryRead("runtime", { phase: "error", environmentId });
      }
    },

    async loadRuntimeLogs() {
      const environmentId = getEnvironmentId();
      const revision = ++logsRevision;
      if (dom.runtimeLogInfo) dom.runtimeLogInfo.textContent = "";
      dom.runtimeLogs.textContent = "Loading…";
      updateSummaryRead("logs", { phase: "loading", environmentId });
      try {
        const payload = await client.getRuntimeLogs(100, environmentId);
        if (!isCurrentOperationsRead(environmentId, revision, logsRevision)) return;
        const lines = Array.isArray(payload.log?.lines)
          ? payload.log.lines
          : [];
        dom.runtimeLogs.textContent = lines.length
          ? lines.join("\n")
          : "No runtime log lines returned.";
        const refreshedAt = Date.now();
        if (dom.runtimeLogInfo) dom.runtimeLogInfo.textContent = logDescription(payload.log, refreshedAt);
        updateSummaryRead("logs", { phase: "ready", environmentId, payload, refreshedAt });
      } catch (error) {
        if (!isCurrentOperationsRead(environmentId, revision, logsRevision)) return;
        dom.runtimeLogs.textContent =
          error instanceof Error ? error.message : String(error);
        updateSummaryRead("logs", { phase: "error", environmentId });
      }
    },

    async loadSystemHealth() {
      const revision = ++healthRevision;
      dom.healthStatus.textContent = "Loading…";
      updateSummaryRead("health", { phase: "loading" });
      try {
        const payload = await client.getSystemHealth();
        if (!isCurrentHealthRead(revision)) return;
        dom.healthStatus.innerHTML = renderSystemHealth(payload, Date.now());
        updateSummaryRead("health", { phase: "ready", payload });
      } catch (error) {
        if (!isCurrentHealthRead(revision)) return;
        dom.healthStatus.innerHTML = `<span class="error-text">${escapeHtml(
          error instanceof Error ? error.message : String(error),
        )}</span>`;
        updateSummaryRead("health", { phase: "error" });
      }
    },
  };
  return controller;
}
