import { sessionDateGroups } from "../lib/session-date-groups.js";

// Keep the same focused control across list refreshes. The listener resolves the
// current siblings on click so cached buttons never hold a previous page of rows.
const controls = new WeakMap();

function sectionToggle(root, key, collapsed, documentRoot) {
  if (controls.get(root)?.collapsed !== collapsed) controls.set(root, { collapsed, buttons: new Map() });
  const cache = controls.get(root).buttons;
  if (cache.has(key)) return cache.get(key);
  const toggle = documentRoot.createElement("button");
  toggle.type = "button";
  toggle.id = "session-section-" + key;
  toggle.className = "session-section-toggle";
  toggle.addEventListener("click", () => {
    if (collapsed.has(key)) collapsed.delete(key);
    else collapsed.add(key);
    toggle.setAttribute("aria-expanded", String(!collapsed.has(key)));
    for (const row of root.children) {
      if (row.dataset.sessionSection === key) row.hidden = collapsed.has(key);
    }
  });
  cache.set(key, toggle);
  return toggle;
}

// Keep rows in the same list for drag targets, keyboard moves and paging.
export function appendSessionSection({
  root, key, label, rows, collapsed, className = "", action, documentRoot = document,
}) {
  const heading = documentRoot.createElement("div");
  heading.className = ("project-section-heading " + className).trim();
  const toggle = sectionToggle(root, key, collapsed, documentRoot);
  toggle.textContent = label;
  toggle.setAttribute("aria-expanded", String(!collapsed.has(key)));
  heading.appendChild(toggle);
  if (action) heading.appendChild(action);
  root.appendChild(heading);
  for (const row of rows) {
    row.dataset.sessionSection = key;
    row.hidden = collapsed.has(key);
    root.appendChild(row);
  }
}

export function appendOrdinarySessions({
  root, sessions, createSessionItem, collapsed, documentRoot = document,
}) {
  for (const { key, label, sessions: group } of sessionDateGroups(sessions)) {
    const rows = group.map(createSessionItem);
    appendSessionSection({
      root, key, label, rows, collapsed, className: "ordinary-conversations-heading", documentRoot,
    });
  }
}
