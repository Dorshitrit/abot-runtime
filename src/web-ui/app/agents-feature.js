import { createAgentsWorkspaceView } from "./components/agents/workspace-view.js";
import { createAgentsWorkspaceController } from "./components/agents/workspace-controller.js";
import { workspaceStorage } from "./services/workspace-state.js";

export function createAgentsFeature({ dom, client, shell, getEnvironmentId, onNavigationChange, onAttendanceChange }) {
  const root = dom.homeDashboardRoot?.querySelector?.("[data-home-agents]");
  const supportsAgents = () => client.supportsAgents?.() === true;
  if (!root) return {
    refreshAvailability() {}, selectedId: () => "", attendedId: () => "",
    supportsAgents: () => false, openRoute: async () => false,
  };

  const view = createAgentsWorkspaceView({ root, onAttendanceChange });
  const controller = createAgentsWorkspaceController({
    client, view, getEnvironmentId, storage: workspaceStorage(), onNavigationChange, onAttendanceChange,
  });
  let ready = false;
  function available() {
    return ready && supportsAgents() && !shell.isInitialSetup() && Boolean(getEnvironmentId());
  }
  function sync() {
    root.hidden = !available();
    controller.setActive(!root.hidden && shell.activeWorkspace() === "home");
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
