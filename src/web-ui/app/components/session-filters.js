import { createSessionActionsMenu } from "./session-actions-menu.js";

const filters = {
  all: { label: "All conversations", path: "M21 11.5a8.5 8.5 0 0 1-8.5 8.5 9 9 0 0 1-4.4-1.1L3 21l1.8-5.6A8.5 8.5 0 1 1 21 11.5Z" },
  unread: { label: "Unread", path: "M19 12a7 7 0 1 0-14 0 7 7 0 1 0 14 0" },
  working: { label: "In progress", path: "M2 12h5l4-9 4 18 3-9h4" },
  pinned: { label: "Pinned", path: "m14 3 7 7-3 1-4 4-1 5-9-9 5-1 4-4zM3 21l6-6" },
  archived: { label: "Archived", path: "M3 4h18v4H3ZM5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" },
};

export function sessionFilterLabel(mode) {
  return filters[mode].label;
}

export function sessionFilterIcon(mode) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${filters[mode].path}"/></svg>`;
}

export function bindSessionFilters({ root, onSelect }) {
  const panel = root?.closest?.(".sessions-panel");
  const trigger = panel?.querySelector("#sessionFilterButton");
  const menu = panel?.querySelector("#sessionFilterMenu");
  const count = panel?.querySelector("#sessionCount");
  if (!trigger || !menu || !count) return () => {};

  const actions = createSessionActionsMenu({
    container: trigger.closest(".sidebar-topline"),
    documentRoot: panel.ownerDocument,
    viewport: panel.ownerDocument.defaultView,
  });
  actions.bind();
  const options = Object.keys(filters).map((mode) => {
    const button = panel.ownerDocument.createElement("button");
    button.type = "button";
    button.className = "session-action";
    button.setAttribute("role", "menuitem");
    button.tabIndex = -1;
    button.innerHTML = `${sessionFilterIcon(mode)}${sessionFilterLabel(mode)}<svg class="filter-check" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 12 5 5L20 6"/></svg>`;
    button.addEventListener("click", () => onSelect(mode));
    return { button, mode };
  });
  // Prepend to retain the existing refresh button and both of its listeners.
  menu.prepend(...options.map(({ button }) => button));
  menu.addEventListener("click", (event) => {
    if (event.target.closest(".session-action")) actions.close({ restoreFocus: true });
  });

  return function update(mode, total) {
    if (count.textContent !== String(total)) count.textContent = String(total);
    trigger.classList.toggle("is-filtered", mode !== "all");
    trigger.title = mode === "all" ? "Filter conversations" : "Filter conversations · " + sessionFilterLabel(mode);
    trigger.setAttribute("aria-label", trigger.title);
    for (const option of options) {
      option.button.setAttribute("aria-current", String(option.mode === mode));
    }
  };
}
