import { appendOrdinarySessions, appendSessionSection } from "./session-section.js";
import { sessionFilterLabel } from "./session-filters.js";

function emptyState(hasConversations, filtered) {
  const empty = document.createElement("div");
  empty.className = "empty-state sidebar-empty-state compact";
  if (filtered) empty.innerHTML = "<strong>No matches</strong><span>Try another filter or search.</span>";
  else if (hasConversations) empty.innerHTML = "<strong>No matches</strong><span>Try a different conversation name or message.</span>";
  else empty.innerHTML = "<strong>No conversations yet</strong><span>Start a new conversation to keep its history here.</span>";
  return empty;
}

export function renderSessionSidebarSections({
  root, sessions, archivedCount, showingArchived, onToggleArchived,
  isPinned, createSessionItem, renderGroups, hasConversations,
  mode, searching, count, collapsed, onClearFilter,
}) {
  let itemIndex = 0;
  const createItem = (session) => createSessionItem(session, itemIndex++);
  if (showingArchived) {
    const notice = document.createElement("p");
    notice.className = "session-archive-notice";
    notice.textContent = "Archived in this ABot installation and environment. Restore a conversation from its menu.";
    root.appendChild(notice);
  }
  const results = searching || (mode !== "all" && !showingArchived);
  if (results) {
    // Keep the project context of the open conversation current during search.
    renderGroups({ root, sessions: [], createSessionItem: createItem, results: true, collapsed });
    const label = mode === "all" ? "Search results" : sessionFilterLabel(mode);
    const rows = sessions.map(createItem);
    if (!rows.length) rows.push(emptyState(hasConversations, true));
    let action;
    if (mode !== "all") {
      action = document.createElement("button");
      action.type = "button";
      action.className = "session-clear-filter";
      action.title = "Clear filter";
      action.setAttribute("aria-label", action.title);
      action.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 6 12 12M6 18 18 6"/></svg>';
      action.addEventListener("click", onClearFilter);
    }
    appendSessionSection({
      root, key: "results", label: searching ? label + " · " + count : label,
      rows, collapsed, action,
    });
  } else {
    const pinned = sessions.filter((session) => isPinned(session.id));
    const regular = sessions.filter((session) => !isPinned(session.id));
    if (pinned.length) {
      appendSessionSection({
        root, key: "pinned", label: "Pinned", className: "pinned-conversations-heading",
        rows: pinned.map(createItem), collapsed,
      });
    }
    const grouped = renderGroups({ root, sessions: regular, createSessionItem: createItem, collapsed });
    if (!grouped) {
      appendOrdinarySessions({ root, sessions: regular, createSessionItem: createItem, collapsed });
      if (!sessions.length) root.appendChild(emptyState(hasConversations, false));
    }
  }
  if (!archivedCount && !showingArchived) return;
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "session-archive-toggle";
  toggle.title = "Conversations archived in this ABot installation and environment";
  toggle.textContent = showingArchived ? "Back to conversations" : `Archived (${archivedCount})`;
  toggle.setAttribute("aria-pressed", String(showingArchived));
  toggle.addEventListener("click", onToggleArchived);
  root.appendChild(toggle);
}
