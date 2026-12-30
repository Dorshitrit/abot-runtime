import { createAgentsWorkspaceView } from "./components/agents/workspace-view.js";
import { createAgentsWorkspaceController } from "./components/agents/workspace-controller.js";
import { createAgentRailPlacement } from "./components/agents/rail-placement.js";
import { workspaceStorage } from "./services/workspace-state.js";

export function createAgentsFeature({ dom, client, shell, getEnvironmentId, onProjectCreated, onNavigationChange, onAttendanceChange }) {
  const root = dom.homeDashboardRoot?.querySelector?.("[data-home-agents]");
  const supportsAgents = () => client.supportsAgents?.() === true;
  if (!root) return {
    refreshAvailability() {}, selectedId: () => "", attendedId: () => "",
    supportsAgents: () => false, openRoute: async () => false,
  };

  const view = createAgentsWorkspaceView({ root, onAttendanceChange });
  const controller = createAgentsWorkspaceController({
    client, view, getEnvironmentId, storage: workspaceStorage(), onProjectCreated, onNavigationChange, onAttendanceChange,
  });
  const placement = createAgentRailPlacement({
    rail: dom.app.querySelector("[data-rail-agents]"), view, onLayoutChange: sync, getEnvironmentId,
    prepareHome: () => shell.prepareWorkspaceActivation("home", { focus: false }),
    isHome: () => shell.activeWorkspace() === "home",
    onAction: controller.handleBarClick,
  });
  let ready = false;
  function available() {
    return ready && supportsAgents() && !shell.isInitialSetup() && Boolean(getEnvironmentId());
  }
  function sync() {
    root.hidden = !available();
    const inRail = placement.sync(!root.hidden);
    controller.setActive(!root.hidden && shell.activeWorkspace() === "home", inRail);
  }
  controller.bind();
  shell.subscribeWorkspaceChange(() => {
    sync();
    if (shell.activeWorkspace() === "home") view.focusDialog();
  });
  shell.subscribeRuntimeAvailabilityChange(sync);
  dom.environmentSelect.addEventListener("change", sync);
  return {
    supportsAgents,
    refreshAvailability() { ready = true; sync(); },
    selectedId: () => available() ? controller.selectedId() : "",
    attendedId: () => available() && shell.activeWorkspace() === "home" && view.isAttended() ? controller.selectedId() : "",
    openRoute: (id) => controller.openRoute(id),
  };
}
