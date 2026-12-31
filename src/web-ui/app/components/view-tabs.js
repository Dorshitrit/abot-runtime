import { escapeAttribute, escapeHtml } from "../lib/text-format.js";

// Item content and optional actions are markup from the calling renderer.
export function renderViewTabs({ id, label, items, active, actions = "" }) {
  const selected = items.find((item) => item.id === active) ?? items[0];
  const tabs = items.map((item) => {
    const key = escapeAttribute(`${id}-${item.id}`);
    return `<button type="button" role="tab" class="view-tab" id="${key}-tab"
      aria-controls="${key}-panel" data-view-control="${key}" aria-selected="${item === selected}"
      tabindex="${item === selected ? 0 : -1}">${escapeHtml(item.label)}${Number.isInteger(item.count) ? `<small>${item.count}</small>` : ""}</button>`;
  });
  const panels = items.map((item) => {
    const key = escapeAttribute(`${id}-${item.id}`);
    return `<div class="view-tab-panel" role="tabpanel" aria-labelledby="${key}-tab"
      id="${key}-panel" ${item === selected ? "" : "hidden"}>${item.content}</div>`;
  });
  return `<div class="view-tabs">
    <div class="view-tabs-bar">
      <div class="view-tabs-list" role="tablist" aria-label="${escapeAttribute(label)}" data-view-tabs="${escapeAttribute(id)}">
        ${tabs.join("")}
      </div>${actions}
    </div>
    ${panels.join("")}
  </div>`;
}

export function captureViewTabs(root) {
  return new Map(Array.from(root.querySelectorAll("[data-view-tabs]"), (list) => [
    list.dataset.viewTabs,
    list.querySelector('[aria-selected="true"]')?.getAttribute("aria-controls"),
  ]));
}

export function mountViewTabs(root, previous = new Map()) {
  const panels = new Map(Array.from(root.querySelectorAll(".view-tab-panel"), (panel) =>
    [panel.getAttribute("id"), panel]));
  for (const list of root.querySelectorAll("[data-view-tabs]")) {
    const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
    function select(current) {
      for (const tab of tabs) {
        const selected = tab === current;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
        panels.get(tab.getAttribute("aria-controls")).hidden = !selected;
      }
    }
    const saved = previous.get(list.dataset.viewTabs);
    const restored = tabs.find((tab) => tab.getAttribute("aria-controls") === saved);
    if (restored) select(restored);
    bindViewTabControls(tabs, (tab, keyboard) => {
      select(tab);
      if (keyboard) tab.focus();
    });
  }
}

// A controlled workspace can route tab changes through its own draft guards.
export function bindViewTabControls(tabs, select) {
  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => select(tab));
    tab.addEventListener("keydown", (event) => {
      const next = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      }[event.key];
      if (!Number.isInteger(next)) return;
      event.preventDefault();
      select(tabs[next], true);
    });
  });
}
