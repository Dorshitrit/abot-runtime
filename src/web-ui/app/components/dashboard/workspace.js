import { renderHomeGreeting } from "./greeting.js";
import { updateLiveRegion } from "../../lib/live-region.js";
import { createDashboardRecent } from "./recent.js";
import { renderDashboardAutomations } from "./automations.js";
import { createBasketSourcePicker } from "../information-basket/source-picker.js";
import { renderDashboardResources, dashboardResourcesSummary, hasDashboardResourceAttention } from "./resources-attention.js";
import { createCompactHomeLayout } from "./compact-layout.js";
import { dashboardWidgetSummaries } from "./widget-summaries.js";
import {
  dashboardApprovalIndex,
  hasPendingDashboardApprovals,
  renderDashboardApprovals,
} from "./approvals.js";

export function createDashboardWorkspace({ root, actions, passiveLearning }) {
  root.classList.add("home-workspace");
  root.innerHTML = `<div class="home-workspace-body">
    <div class="home-workspace-content">
      <div class="home-hero">
        <div class="home-greeting" data-home-greeting></div>
        <div class="home-hero-actions">
          <div class="home-memory-tip" data-dashboard-memory hidden></div>
          <div class="home-tables-tip" data-dashboard-tables hidden></div>
          <div data-home-errors></div>
          <section class="home-panel home-learning-panel" data-dashboard-learning hidden><div data-dashboard-learning-content></div></section>
        </div>
      </div>
      <section class="home-agents" data-home-agents aria-label="Agents" hidden></section>
      <section class="home-panel home-resources-panel" aria-label="Resources needing attention" data-dashboard-resources hidden></section>
      <section class="home-automation-status" aria-label="Automations in progress" aria-live="polite" data-dashboard-automations hidden></section>
      <div class="home-overview">
        <section class="home-panel home-recent-panel" aria-label="Recent conversations" data-dashboard-conversations></section>
        <section class="home-panel home-activity-panel" aria-label="Recent activity" data-dashboard-activity></section>
      </div>
      <div class="home-setup-host" data-dashboard-setup hidden></div>
      <section class="home-panel home-approvals-panel" aria-label="Pending approvals" data-dashboard-approvals hidden></section>
    </div>
    <section class="home-account-cards" aria-label="Calendar and inbox" hidden>
      <div data-home-calendar></div>
      <div data-home-gmail></div>
    </section>
    <div class="home-approval-dock" data-dashboard-approval-dock hidden></div>
    <section class="home-workspace-start" aria-label="Start a new conversation">
      <div class="home-composer-host" data-dashboard-composer></div>
    </section>
    <section class="home-connections" aria-label="Connections" hidden>
      <section class="home-connection-slot" data-home-computer hidden aria-label="Computer access"></section>
      <section class="home-connection-slot" data-home-socket hidden aria-label="Socket connection"></section>
      <section class="home-connection-slot" data-home-llama hidden aria-label="Local llama.cpp server"></section>
      <section class="home-connection-slot" data-home-sandbox hidden aria-label="Sandbox"></section>
    </section>
  </div>`;
  const overview = root.querySelector(".home-overview");
  const accounts = root.querySelector(".home-account-cards");
  const connections = root.querySelector(".home-connections");
  const activity = root.querySelector("[data-dashboard-activity]");
  const conversations = root.querySelector("[data-dashboard-conversations]");
  const approvals = root.querySelector("[data-dashboard-approvals]");
  const approvalDock = root.querySelector("[data-dashboard-approval-dock]");
  const content = root.querySelector(".home-workspace-content");
  const composerHost = root.querySelector("[data-dashboard-composer]");
  const setupHost = root.querySelector("[data-dashboard-setup]");
  const greeting = root.querySelector("[data-home-greeting]");
  const learningPanel = root.querySelector("[data-dashboard-learning]");
  const automationPanel = root.querySelector("[data-dashboard-automations]");
  const resourcesPanel = root.querySelector("[data-dashboard-resources]");
  const resourcePicker = actions.resourcePicker ? createBasketSourcePicker({
    root, actions: actions.resourcePicker, documentRoot: root.ownerDocument,
    idPrefix: "home-resource-picker", heading: "Relink source", actionLabel: "Relink source",
  }) : null;
  let currentSnapshot = {};
  function approvalHome() {
    if (hasPendingDashboardApprovals(currentSnapshot)) return approvalDock;
    return content;
  }
  const returnParents = { approvals: approvalHome };
  const recent = createDashboardRecent({ conversations, activity, getSnapshot: () => currentSnapshot });
  function onDockLayoutChange(scrollDock) {
    // Move the live panels together. In a short window, pinned approvals and
    // accounts could otherwise leave no space to scroll the rest of Home.
    const destination = scrollDock ? content : content.parentElement;
    if (accounts.parentElement === destination) return;
    const focused = root.ownerDocument.activeElement;
    const restoreFocus = accounts.contains(focused) || approvalDock.contains(focused);
    destination.insertBefore(approvalDock, scrollDock ? greeting.parentElement : composerHost.parentElement);
    destination.insertBefore(accounts, scrollDock ? setupHost : approvalDock);
    if (restoreFocus) focused.focus({ preventScroll: true });
  }
  const compactWidgets = createCompactHomeLayout({
    root, content, onLayoutChange: recent.setCompact, onDockLayoutChange,
  });
  for (const [id, label, icon, element] of [
    ["learning", "ABot Spark", "learning", learningPanel],
    ["conversations", "Recent conversations", "conversations", conversations],
    ["activity", "Recent activity", "active", activity],
    ["automations", "Automations", "job", automationPanel],
    ["approvals", "Pending approvals", "success", approvals],
  ]) compactWidgets.register({
    id, label, icon, element,
    getReturnParent: returnParents[id],
    getDesktopControl: id === "activity" ? recent.jobsControl : undefined,
    isAvailable: () => id !== "learning" || Boolean(passiveLearning),
    getSummary: () => dashboardWidgetSummaries(currentSnapshot, passiveLearning?.snapshot?.(), dashboardApprovalIndex(approvals))[id],
  });
  compactWidgets.register({
    id: "resources", label: "Resources", icon: "conversations", element: resourcesPanel,
    isAvailable: () => hasDashboardResourceAttention(currentSnapshot.resourceAttention),
    getSummary: () => dashboardResourcesSummary(currentSnapshot.resourceAttention),
  });
  passiveLearning?.mountHome(root.querySelector("[data-dashboard-learning-content]"), compactWidgets.refresh);
  const handlers = {
    template: (button) => actions.createJob(button.dataset.templateId),
    conversations: () => actions.continueConversation(),
    jobs: () => actions.openJobs(),
    conversation: (button) =>
      actions.openConversation(
        button.dataset.sessionId,
        button.dataset.requestId || undefined,
      ),
    refresh: () => actions.refresh(),
  };
  function handlePanelAction(panel, event) {
    const button = event.target.closest("button[data-dashboard-action], button[data-dashboard-resource-action]");
    if (!button || !panel.contains(button) || button.disabled) return;
    if (button.dataset.dashboardResourceAction) {
      void actions.resourceAction?.(button.dataset.dashboardResourceAction,
        button.dataset.sourceId, Number(button.dataset.sourceRevision));
      return;
    }
    handlers[button.dataset.dashboardAction]?.(button);
  }
  for (const panel of [activity, conversations, approvals, automationPanel, resourcesPanel])
    panel.addEventListener("click", event => handlePanelAction(panel, event));

  function render(snapshot) {
    currentSnapshot = snapshot;
    const setupRequired = snapshot.composerAvailable === false;
    if (!setupRequired) renderHomeGreeting(greeting, new Date(), snapshot.personalPreferences);
    connections.hidden = setupRequired;
    const resourceAttention = snapshot.resourceAttention || {};
    resourcesPanel.hidden = setupRequired || !hasDashboardResourceAttention(resourceAttention);
    const pickerState = resourceAttention.picker || { open: false };
    resourcePicker?.render({ ...pickerState, open: !setupRequired && pickerState.open }, resourceAttention.mutation);
    compactWidgets.setEnabled(!setupRequired);
    const pendingApprovals = hasPendingDashboardApprovals(snapshot);
    approvalDock.hidden = setupRequired || !pendingApprovals;
    // Keep pending actions beside the composer; refresh errors stay in content.
    const approvalParent = approvalHome();
    if (!compactWidgets.isExpanded(approvals) && approvals.parentElement !== approvalParent)
      approvalParent.appendChild(approvals);
    root.classList.toggle("home-setup-active", setupRequired);
    learningPanel.hidden = setupRequired || !passiveLearning;
    const automationMarkup = renderDashboardAutomations(
      snapshot.activeAutomations, snapshot.environmentId, snapshot.automationStatusUnavailable,
    );
    automationPanel.hidden = setupRequired || !automationMarkup;
    overview.hidden = setupRequired;
    accounts.hidden = snapshot.composerAvailable !== true;
    approvals.hidden = setupRequired;
    composerHost.hidden = snapshot.composerAvailable === false;
    setupHost.hidden = snapshot.composerAvailable !== false;
    if (setupRequired) {
      activity.innerHTML = "";
      automationPanel.innerHTML = "";
      conversations.innerHTML = "";
      approvals.innerHTML = "";
      resourcesPanel.innerHTML = "";
      return;
    }

    updateLiveRegion(resourcesPanel, renderDashboardResources(resourceAttention));
    resourcesPanel.setAttribute("aria-busy", String(Boolean(resourceAttention.loading || resourceAttention.mutation)));
    renderDashboardApprovals({
      root: approvals,
      snapshot,
      onDecision: actions.decideApproval,
      onSelectionChange: compactWidgets.refresh,
      documentRoot: root.ownerDocument,
    });
    updateLiveRegion(automationPanel, automationMarkup);

    recent.render();
    compactWidgets.refresh();
  }

  return {
    render, composerHost, setupHost, compactWidgets,
    calendarHost: accounts.querySelector("[data-home-calendar]"),
    gmailHost: accounts.querySelector("[data-home-gmail]"),
    socketHost: root.querySelector("[data-home-socket]"),
    llamaHost: root.querySelector("[data-home-llama]"),
    sandboxHost: root.querySelector("[data-home-sandbox]"),
  };
}
