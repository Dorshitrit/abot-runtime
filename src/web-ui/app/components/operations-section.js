import { bindViewTabControls } from "./view-tabs.js";
import { workspaceIcon } from "./workspace-icon.js";
import { textOf } from "../lib/text-format.js";

export function createOperationsSection({
  buttons,
  pages,
  refreshButtons = {},
  onNavigationChange = () => {},
}) {
  let currentTab = "runtime";
  const availableTabs = new Set(
    buttons.map((button) => textOf(button.dataset.tab)),
  );

  function activateTab(tabName) {
    const normalized = textOf(tabName, "runtime") || "runtime";
    const nextTab = availableTabs.has(normalized) ? normalized : "runtime";
    currentTab = nextTab;
    for (const button of buttons) {
      const active = button.dataset.tab === nextTab;
      button.classList.toggle("active", active);
      button.setAttribute("aria-selected", active ? "true" : "false");
      button.tabIndex = active ? 0 : -1;
    }
    for (const page of pages) {
      const active = page.id === `${nextTab}Tab`;
      page.classList.toggle("active", active);
      page.hidden = !active;
      page.inert = !active;
    }
    for (const [tab, control] of Object.entries(refreshButtons)) {
      if (control) control.hidden = tab !== nextTab;
    }
    onNavigationChange();
  }

  function bind() {
    for (const control of Object.values(refreshButtons)) {
      control?.insertAdjacentHTML("afterbegin", workspaceIcon("refresh"));
    }
    bindViewTabControls(buttons, (button, keyboard) => {
      activateTab(button.dataset.tab);
      if (keyboard) button.focus();
    });
  }

  return { activateTab, activeTab: () => currentTab, bind };
}
