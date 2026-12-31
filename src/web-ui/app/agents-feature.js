import { createAgentsWorkspaceView } from "./components/agents/workspace-view.js";
import { createAgentsWorkspaceController } from "./components/agents/workspace-controller.js";
import { createAgentRailPlacement } from "./components/agents/rail-placement.js";
import { workspaceStorage } from "./services/workspace-state.js";

export function createAgentsFeature({ dom, client, shell, getEnvironmentId, onProjectCreated, onNavigationChange, onAttendanceChange, onChatRevealed }) {
  const root = dom.homeDashboardRoot?.querySelector?.("[data-home-agents]");
  const supportsAgents = () => client.supportsAgents?.() === true;
  if (!root) return {
    refreshAvailability() {}, selectedId: () => "", attendedId: () => "", coversChat: () => false,
    supportsAgents: () => false, openRoute: async () => false,
  };

  const isHome = () => shell.activeWorkspace() === "home";
  let overlay = null;
  let coveredEnvironment = null;
  const view = createAgentsWorkspaceView({ root, onAttendanceChange: refreshAttendance });
  const controller = createAgentsWorkspaceController({
    client, view, getEnvironmentId, storage: workspaceStorage(), onProjectCreated, onAttendanceChange,
    onNavigationChange() { if (isHome()) onNavigationChange?.(); },
    onLastWindowClosed() {
      if (!overlay) return;
      overlay = null;
      sync();
    },
  });
  const placement = createAgentRailPlacement({
    rail: dom.app.querySelector("[data-rail-agents]"), view, onLayoutChange: sync, getEnvironmentId,
    prepareHome: () => shell.prepareWorkspaceActivation("home", { focus: false }),
    isHome, showConversations,
    onAction: controller.handleBarClick,
  });
  let ready = false;
  function available() {
    return ready && supportsAgents() && !shell.isInitialSetup() && Boolean(getEnvironmentId());
  }
  function showConversations() {
    if (!available()) return false;
    if (isHome()) return true;
    overlay = { workspace: shell.activeWorkspace(), environment: getEnvironmentId() };
    sync();
    view.focusDialog();
    return Boolean(overlay);
  }
  function overlayIsCurrent() {
    if (!overlay) return false;
    if (overlay.workspace !== shell.activeWorkspace()) return false;
    return overlay.environment === getEnvironmentId();
  }
  function attendedId() {
    if (!available() || (!isHome() && !overlayIsCurrent())) return "";
    return view.isAttended() ? controller.selectedId() : "";
  }
  // A menu can interrupt agent attendance without exposing the chat behind its window.
  function coversChat() {
    if (overlay?.workspace !== "chat" || !overlayIsCurrent()) return false;
    return view.hasExpandedWindow();
  }
  function refreshAttendance() {
    const previous = coveredEnvironment;
    coveredEnvironment = coversChat() ? getEnvironmentId() : null;
    onAttendanceChange?.();
    if (coveredEnvironment || !previous) return;
    if (previous !== getEnvironmentId()) return;
    if (shell.activeWorkspace() === "chat") onChatRevealed?.();
  }
  function sync() {
    root.hidden = !available();
    const inRail = placement.sync(!root.hidden);
    if (!inRail || !overlayIsCurrent()) overlay = null;
    const moved = view.setOverlayHost(overlay ? dom.app : null);
    controller.setActive(!root.hidden && (isHome() || Boolean(overlay)), inRail);
    if (moved) refreshAttendance();
  }
  controller.bind();
  shell.subscribeWorkspaceChange(() => {
    sync();
    if (isHome()) view.focusDialog();
  });
  shell.subscribeRuntimeAvailabilityChange(sync);
  dom.environmentSelect.addEventListener("change", sync);
  return {
    supportsAgents,
    refreshAvailability() { ready = true; sync(); },
    selectedId: () => available() ? controller.selectedId() : "",
    attendedId, coversChat,
    openRoute: (id) => controller.openRoute(id),
  };
}
