import {
  canReorderSidebarSessions, moveSidebarSession, orderSidebarSessions, sessionSidebarGroup,
} from "../lib/session-sidebar-order.js";
import { createSessionSidebarDrag } from "../components/session-sidebar-drag.js";
import { renderSessionSidebarSections } from "../components/session-sidebar-sections.js";
import { filterSessionsByArchiveState } from "../lib/session-archive-visibility.js";

export function createSessionSidebarController({
  state, preferences, updatePinnedSessions, selectedEnvironmentId = () => "", render, showToast, getFilteredSessions, getPageInfo = () => undefined,
  getDeletedProjectIds = () => [],
}) {
  let mode = "all";
  const collapsed = new Set();
  let lastQuery = "";
  const isArchiveView = () => mode === "archived";
  function setFilter(value) {
    if (value === mode) return;
    mode = value;
    collapsed.delete("results");
    render();
  }
  let environmentId = selectedEnvironmentId();
  let sidebarRoot = null;

  function savedPreferences() {
    const selected = selectedEnvironmentId();
    if (environmentId !== selected) {
      mode = "all";
      collapsed.clear();
    }
    environmentId = selected;
    return preferences?.loadSessionSidebar?.(environmentId) ?? {
      archivedSessionIds: [], orderedSessionIds: [],
    };
  }

  function orderedSessions() {
    return orderSidebarSessions(
      state.sessions, state.pinnedSessionIds, savedPreferences().orderedSessionIds,
    );
  }

  function visibleSessions() {
    const saved = savedPreferences();
    return filterSessionsByArchiveState(orderedSessions(), saved.archivedSessionIds, isArchiveView());
  }

  function canMoveSidebarSession(sourceId, targetId) {
    if (isArchiveView()) return false;
    const sessions = visibleSessions();
    return canReorderSidebarSessions(
      sessions.find((session) => session.id === sourceId),
      sessions.find((session) => session.id === targetId),
      state.pinnedSessionIds, getDeletedProjectIds(),
    );
  }

  async function saveSidebar(value) {
    try {
      await preferences.saveSessionSidebar(environmentId, value);
      return true;
    } catch {
      showToast?.("Could not save conversation preferences in ABot", "failed");
      return false;
    }
  }

  async function move(sourceId, targetId, placement) {
    if (!canMoveSidebarSession(sourceId, targetId)) return;
    if (state.pinnedSessionIds.includes(sourceId)) {
      try {
        await updatePinnedSessions((pins) => moveSidebarSession(pins, sourceId, targetId, placement));
      } catch {
        showToast?.("Could not save pinned conversation order", "failed");
        return;
      }
      render();
      return;
    }
    const saved = savedPreferences();
    const rankedIds = new Set(saved.orderedSessionIds);
    const unrankedIds = orderedSessions().map((session) => session.id).filter((id) => !rankedIds.has(id));
    saved.orderedSessionIds = moveSidebarSession(
      [...unrankedIds, ...saved.orderedSessionIds], sourceId, targetId, placement,
    );
    if (await saveSidebar(saved)) render();
  }

  async function moveInDirection(session, direction) {
    const group = sessionSidebarGroup(session, state.pinnedSessionIds, getDeletedProjectIds());
    const siblings = getFilteredSessions().filter(isSessionVisibleInSidebar).filter((candidate) =>
      sessionSidebarGroup(candidate, state.pinnedSessionIds, getDeletedProjectIds()) === group,
    );
    const index = siblings.findIndex((candidate) => candidate.id === session.id);
    if (index < 0) return;
    const target = siblings[index + direction];
    if (!target) return;
    await move(session.id, target.id, direction < 0 ? "before" : "after");
    document.getElementById(`session-open-${encodeURIComponent(session.id)}`)?.focus();
  }

  function isSessionVisibleInSidebar(session) {
    const button = document.getElementById(`session-open-${encodeURIComponent(session.id)}`);
    if (!sidebarRoot?.contains(button)) return false;
    for (let node = button; node !== sidebarRoot; node = node.parentElement) {
      if (node.hidden) return false;
    }
    return true;
  }

  async function setSessionArchived(sessionId, archived) {
    if (!sessionId) return false;
    const saved = savedPreferences();
    if (saved.archivedSessionIds.includes(sessionId) === archived) return true;
    saved.archivedSessionIds = archived
      ? [...saved.archivedSessionIds, sessionId]
      : saved.archivedSessionIds.filter((id) => id !== sessionId);
    if (!await saveSidebar(saved)) return false;
    render();
    sidebarRoot?.querySelector(".session-archive-toggle")?.focus();
    showToast?.(archived ? "Conversation archived" : "Conversation restored");
    return true;
  }

  function toggleArchive(sessionId) {
    const archived = savedPreferences().archivedSessionIds.includes(sessionId);
    return setSessionArchived(sessionId, !archived);
  }

  function archiveSession(sessionId) {
    return setSessionArchived(sessionId, true);
  }

  const drag = createSessionSidebarDrag({ canMove: canMoveSidebarSession, onMove: move });

  function bindItem(item, session) {
    const showingArchived = isArchiveView();
    item.querySelector(".archive-action")?.addEventListener("click", () => toggleArchive(session.id));
    const pinAction = item.querySelector(".pin-action");
    if (pinAction) {
      pinAction.hidden = showingArchived;
      pinAction.disabled = showingArchived;
    }
    for (const [selector, direction] of [[".move-up-action", -1], [".move-down-action", 1]]) {
      const button = item.querySelector(selector);
      if (!button) continue;
      button.hidden = showingArchived;
      button.disabled = showingArchived;
      button.addEventListener("click", () => moveInDirection(session, direction));
    }
    if (!showingArchived) drag.bind(item, session.id);
  }

  function renderSections(options) {
    sidebarRoot = options.root;
    drag.reset();
    const saved = savedPreferences();
    const showingArchived = isArchiveView();
    const query = String(state.sessionQuery ?? "").trim();
    if (query !== lastQuery) {
      collapsed.delete("results");
      collapsed.delete("matching-projects");
      lastQuery = query;
    }
    renderSessionSidebarSections({
      mode, collapsed, searching: Boolean(query),
      onClearFilter: () => {
        setFilter("all");
        sidebarRoot.closest(".sessions-panel")?.querySelector("#sessionFilterButton")?.focus();
      },
      ...options,
      archivedCount: getPageInfo()?.archivedCount ?? filterSessionsByArchiveState(state.sessions, saved.archivedSessionIds, true).length,
      showingArchived,
      onToggleArchived: () => {
        setFilter(showingArchived ? "all" : "archived");
        sidebarRoot.querySelector(".session-archive-toggle")?.focus();
      },
      isPinned: (id) => !showingArchived && state.pinnedSessionIds.includes(id),
      hasConversations: state.sessions.length > 0,
    });
  }

  return {
    paginationQuery: () => ({ ...savedPreferences(), archived: isArchiveView(), pinnedSessionIds: state.pinnedSessionIds }),
    archiveSession, bindItem, renderSections, visibleSessions, isArchiveView, setFilter,
    filter: () => mode,
  };
}
