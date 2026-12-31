import { confirmDialog } from "./components/confirmation-dialog.js";
import { createTablesWorkspace, mountTablesWorkspace } from "./components/tables/workspace.js";
import { createTablesController } from "./controllers/tables-controller.js";
import { createTablesAccessView } from "./components/tables/access.js";
import { createTablesAccessController } from "./controllers/tables-access-controller.js";

export function createTablesFeature({ dom, client, shell, getEnvironmentId,
  documentRoot = document, viewport = window }) {
  mountTablesWorkspace(dom, documentRoot);
  let view;
  const controller = createTablesController({
    client, getEnvironmentId, confirm: confirmDialog, loadPersonalization: true,
    render: (snapshot, partial) => view?.render(snapshot, partial),
  });
  view = createTablesWorkspace({ root: dom.tablesRoot, actions: controller });
  view.render(controller.snapshot());
  let poll;
  let bound = false;
  let accessView;
  const access = createTablesAccessController({
    client, getEnvironmentId, render: state => accessView?.render(state),
  });
  function refreshAccess() {
    const visible = ["home", "tables"].includes(shell.activeWorkspace());
    void access.refresh(visible && shell.isWorkspaceAvailable("tables"));
  }
  function refreshIfIdle() {
    if (documentRoot.visibilityState !== "hidden" && view.idle()) void controller.refreshIfIdle();
  }
  function refreshOnReturn() {
    if (documentRoot.visibilityState === "hidden") return;
    refreshAccess();
    refreshIfIdle();
  }
  function setActive(active) {
    viewport.clearInterval(poll);
    void controller.setActive(active);
    if (active) poll = viewport.setInterval(refreshIfIdle, 12000);
  }
  shell.addWorkspaceGuard(({ from, to }) => {
    if (from !== "tables" || to === "tables") return true;
    return controller.prepareLeave();
  });
  shell.subscribeWorkspaceChange(workspace => {
    setActive(workspace === "tables");
    refreshAccess();
  });
  function bind() {
    if (bound) return;
    bound = true;
    accessView = createTablesAccessView({
      root: dom.tablesWorkspacePanel.querySelector("[data-tables-access]"),
      home: dom.homeDashboardRoot.querySelector("[data-dashboard-tables]"),
      onChange: access.change, onRetry: refreshAccess,
      onOpen: () => shell.activateWorkspace("tables", { focus: false }),
    });
    dom.environmentSelect.addEventListener("change", () => {
      controller.environmentChanged();
      refreshAccess();
    });
    documentRoot.addEventListener("visibilitychange", refreshOnReturn);
    viewport.addEventListener("focus", refreshOnReturn);
    viewport.addEventListener("beforeunload", event => {
      if (!controller.isDirty()) return;
      event.preventDefault();
      event.returnValue = "";
    });
  }
  function refreshAvailability() {
    const available = client.supportsTables();
    dom.tablesWorkspaceButton.hidden = !available;
    dom.tablesWorkspaceButton.disabled = !available || dom.tablesWorkspaceButton.dataset.onboardingBlocked === "true";
    if (!available) setActive(false);
    refreshAccess();
  }
  shell.subscribeRuntimeAvailabilityChange(refreshAvailability);
  return { bind, refreshAvailability, prepareEnvironmentChange: controller.prepareLeave,
    isWorkspaceAvailable: destination => destination !== "tables" || client.supportsTables() };
}
