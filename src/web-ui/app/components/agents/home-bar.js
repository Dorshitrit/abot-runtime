import { dashboardIcon } from "../dashboard/icons.js";
import { renderAgentActivity } from "./activity-feed.js";
import { renderAgentButton } from "./appearance.js";
import { renderAgentApprovalTray } from "./approval-attention.js";
import { createAgentBarPopovers } from "./bar-popovers.js";

function agentPriority(agent) {
  if (agent.id === "abot") return 0;
  if (agent.workStatus === "awaiting_approval") return 1;
  if (agent.workStatus === "awaiting_user_decision" || agent.budgetStop) return 2;
  if (agent.latestUnreadReply) return 3;
  if (agent.hasWork) return 4;
  return 5;
}

function barCapacity(width) {
  if (width < 458) return 3;
  if (width < 615) return 4;
  return 5;
}

export function projectAgentBar(catalog, width) {
  const available = catalog.filter(agent => agent.status !== "archived");
  const limit = barCapacity(width);
  const overflow = available.length > limit;
  // Keep ABot and approvals first. With less room, also surface
  // unread replies and in-progress work before idle agents.
  const rank = agent => overflow ? agentPriority(agent) : Math.min(agentPriority(agent), 2);
  available.sort((a, b) => rank(a) - rank(b));
  const shown = overflow ? available.slice(0, limit - 1) : available;
  const inline = shown.filter(agent => agent.workStatus === "awaiting_approval");
  return {
    available, shown,
    archived: catalog.length !== available.length,
    overflowCount: available.length - shown.length,
    attention: renderAgentApprovalTray(available, new Set(inline.map(agent => agent.id))),
  };
}

function barMarkup() {
  return `<div class="agents-bar-host">
    <div class="agents-bar" role="group" aria-label="Your agents">
      <div class="agents-bar-list"></div>
      <button type="button" class="agents-bar-overflow" data-bar-popup="directory" aria-expanded="false" hidden></button>
      <div class="agents-bar-tools">
        <span class="rail-group-title">Agents</span>
        <button type="button" data-bar-popup="activity" aria-label="Agent activity" aria-expanded="false" title="Agent activity">
          ${dashboardIcon("collecting")}<span>Activity</span>
        </button>
        <button type="button" data-agents-action="create" aria-label="Add agent" title="Add agent">
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M4 12h16M12 4v16"/></svg><span>Add agent</span>
        </button>
        <button type="button" data-bar-popup="more" aria-label="More agent options" aria-expanded="false" title="More agent options" hidden>
          <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M5 12h.1M12 12h.1M19 12h.1" stroke-width="3"/></svg>
        </button>
      </div>
    </div>
  </div>
  <aside class="agents-approval-tray" aria-label="Agents needing attention" aria-live="polite" hidden></aside>
  <section class="agents-bar-popup" hidden>
    <button type="button" data-bar-close aria-label="Close agent panel">×</button>
    <div data-bar-content></div>
  </section>
  <aside class="agents-hover" role="tooltip" hidden></aside>`;
}

function popupMarkup(kind, model) {
  const { available, archived } = model;
  if (kind === "activity") return `<div class="agents-activity-feed">${renderAgentActivity(available)}</div>`;
  if (kind === "directory") {
    const entries = available.map(agent => renderAgentButton(agent));
    return `<h2>All agents</h2><div class="agents-directory">${entries.join("")}</div>`;
  }
  const archive = archived ? '<button type="button" data-agents-action="archived">Archived</button>' : "";
  const directory = available.length ? `<button type="button" data-bar-popup="directory">All agents <span>${available.length}</span></button>` : "";
  return `<h2>Agents</h2><div class="agents-bar-options">${directory}${archive}</div>`;
}

/** Catalog refreshes run while typing or navigating by keyboard. Leave
 * unchanged nodes in place and restore the exact target when rows change. */
function createBarMarkupWriter(documentRoot) {
  const previous = new WeakMap();
  return (container, markup, fallback) => {
    if (previous.get(container) === markup) return;
    previous.set(container, markup);
    const focused = documentRoot.activeElement;
    const restore = container.contains(focused) && focused.matches("button");
    const scroll = container.scrollTop;
    container.innerHTML = markup;
    container.scrollTop = scroll;
    if (!restore) return;
    const replacement = [...container.querySelectorAll("button")].find(button =>
      button.dataset.agentId === focused.dataset.agentId &&
      button.dataset.activityId === focused.dataset.activityId &&
      button.dataset.agentsAction === focused.dataset.agentsAction &&
      button.dataset.barPopup === focused.dataset.barPopup);
    (replacement || fallback)?.focus({ preventScroll: true });
  };
}

export function createAgentHomeBar({ root, viewport = window, documentRoot = document }) {
  root.innerHTML = barMarkup();
  const find = selector => root.querySelector(selector);
  const bar = find(".agents-bar"), list = find(".agents-bar-list");
  const tray = find(".agents-approval-tray"), more = find('[data-bar-popup="more"]');
  const extra = find(".agents-bar-overflow"), content = find("[data-bar-content]");
  const create = find('[data-agents-action="create"]');
  const write = createBarMarkupWriter(documentRoot);
  let catalog = [], opened = new Set(), capacity, model;

  function syncOpenButtons() {
    for (const button of root.querySelectorAll(".agents-bar-agent")) {
      button.setAttribute("aria-pressed", String(opened.has(button.dataset.agentId)));
    }
  }

  function populate(kind) {
    write(content, popupMarkup(kind, model), find("[data-bar-close]"));
    syncOpenButtons();
  }

  const popovers = createAgentBarPopovers({ root, viewport, documentRoot, populate });
  function agentTrigger(id) {
    const button = [...list.querySelectorAll("[data-agent-id]")].find(item => item.dataset.agentId === id);
    return button || (extra.hidden ? null : extra);
  }

  function renderCatalog(agents) {
    catalog = agents;
    const docked = Boolean(root.closest("[data-rail-agents]"));
    const width = docked ? Infinity : root.clientWidth;
    capacity = barCapacity(width);
    model = projectAgentBar(agents, width);
    const { shown, available, archived, overflowCount, attention } = model;
    const single = !docked && available.length === 1;
    bar.classList.toggle("is-single", single);
    extra.hidden = !overflowCount;
    extra.textContent = "+" + overflowCount;
    extra.setAttribute("aria-label", `Show all agents (${overflowCount} more)`);
    more.hidden = !archived && (docked || available.length < 2);
    write(list, shown.map(agent => renderAgentButton(agent, { single })).join(""), extra.hidden ? create : extra);
    write(tray, attention, create);
    tray.hidden = !attention;
    syncOpenButtons();
    popovers.refresh(model);
  }

  const observer = viewport.ResizeObserver && new viewport.ResizeObserver(() => {
    if (!root.closest("[data-rail-agents]") && root.clientWidth && capacity !== barCapacity(root.clientWidth)) renderCatalog(catalog);
    else popovers.reposition();
  });
  // The composer and approval dock can resize Home without a window resize.
  for (const element of [root, root.closest(".home-workspace-content"), root.parentElement?.previousElementSibling]) {
    if (element) observer?.observe(element);
  }
  renderCatalog([]);
  return {
    renderCatalog,
    setOpen(ids) { opened = new Set(ids); syncOpenButtons(); },
    anchorFor(id) {
      const trigger = agentTrigger(id);
      return trigger?.querySelector(".agents-orb") || trigger;
    },
    focusAgent(id) { (agentTrigger(id) || create).focus({ preventScroll: true }); },
    hover: popovers.hover, hideHover: popovers.hideHover, dismiss: popovers.dismiss, isOpen: popovers.isOpen,
    dispose() { observer?.disconnect(); popovers.dispose(); },
  };
}
