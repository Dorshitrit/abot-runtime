import { bindViewTabControls } from "../view-tabs.js";

export function createNotificationTabs(root) {
  const toolbar = root.querySelector(".notifications-toolbar");
  const tabs = ["notifications", "settings"].map((name) => ({
    name,
    button: root.querySelector(`[data-notification-tab="${name}"]`),
    panel: root.querySelector(`[data-notification-panel="${name}"]`),
  }));

  function hasNotificationTabSurface(tab) {
    if (!tab?.button) return false;
    return Boolean(tab.panel);
  }

  function activate(name, { focus = false } = {}) {
    const selected = tabs.find((tab) => tab.name === name);
    if (!hasNotificationTabSurface(selected)) return false;
    for (const tab of tabs) {
      if (!hasNotificationTabSurface(tab)) continue;
      const active = tab === selected;
      tab.panel.hidden = !active;
      tab.panel.inert = !active;
      tab.button.setAttribute("aria-selected", String(active));
      tab.button.tabIndex = active ? 0 : -1;
      tab.button.classList.toggle("active", active);
    }
    if (toolbar) toolbar.hidden = name !== "notifications";
    if (focus) selected.button.focus();
    return true;
  }

  const controls = tabs.filter(hasNotificationTabSurface).map(tab => tab.button);
  bindViewTabControls(controls, (button, keyboard) =>
    activate(button.dataset.notificationTab, { focus: keyboard }));
  activate("notifications");
  return { activate };
}
