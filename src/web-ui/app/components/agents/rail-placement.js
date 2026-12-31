/** The roster can stay docked even while its conversation windows are hidden. */
export function createAgentRailPlacement({
  rail, view, onLayoutChange, getEnvironmentId, prepareHome, isHome, showConversations, onAction,
}) {
  if (!rail) return { sync: () => false };
  const doc = rail.ownerDocument;
  const viewport = doc.defaultView;
  const desktop = viewport.matchMedia("(min-width: 761px)");
  const bar = view.barRoot;
  const mode = new viewport.MutationObserver(onLayoutChange);
  mode.observe(doc.documentElement, { attributes: true, attributeFilter: ["data-navigation"] });
  desktop.addEventListener("change", onLayoutChange);

  function canDockRoster(available) {
    if (!available || !desktop.matches) return false;
    return doc.documentElement.dataset.navigation !== "icons";
  }

  function sync(available) {
    const docked = canDockRoster(available);
    // Hiding or moving the roster can blur its button before the new layout renders.
    const focused = doc.activeElement;
    const agentId = bar.contains(focused) ? focused.dataset.agentId : null;
    rail.hidden = !docked;
    const parent = docked ? rail : view.root;
    if (bar.parentElement === parent) return docked;
    view.dismissBar();
    parent.prepend(bar);
    view.refreshBar();
    if (!available || (!docked && !isHome())) return docked;
    if (bar.contains(focused) && !focused.closest("[hidden]")) focused.focus({ preventScroll: true });
    else if (agentId) view.focusAgent(agentId);
    return docked;
  }

  function canFollowAgent(button, environment) {
    if (rail.hidden || bar.inert || !bar.contains(button)) return false;
    return Boolean(environment && environment === getEnvironmentId());
  }

  async function followAgent(event) {
    const button = event.target.closest("button");
    if (!button || button.disabled) return;
    if (!button.dataset.agentId && !button.dataset.agentsAction) return;
    const environment = getEnvironmentId();
    if (!canFollowAgent(button, environment)) return;
    if (button.dataset.agentId) return openConversation(event);
    // Creation and archive management still use the guarded Home flow.
    const onHome = isHome();
    const activate = onHome ? null : await prepareHome();
    if (!canFollowAgent(button, environment)) return;
    if (!onHome && !activate?.()) return;
    if (!isHome() || !canFollowAgent(button, environment)) return;
    await onAction(event);
  }
  function openConversation(event) {
    if (showConversations()) return onAction(event);
  }
  rail.addEventListener("click", event => followAgent(event).catch(error => view.error(error.message)));
  return { sync };
}
