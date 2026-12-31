import { bindViewTabControls, renderViewTabs } from "../view-tabs.js";
import { renderPluginDiscovery } from "./discovery-rendering.js";

export function renderPluginTabs(installed, discovery, active, count) {
  const tabs = renderViewTabs({
    id: "plugin",
    label: "Plugin views",
    active,
    items: [
      { id: "installed", label: "Installed", count, content: installed },
      { id: "discover", label: "Discover", content: renderPluginDiscovery(discovery) },
    ],
    actions: '<div data-plugin-sandbox-slot></div>',
  });
  return `<div class="plugin-workspace">${tabs}</div>`;
}

export function bindPluginTabs(root, activate) {
  const controls = Array.from(root.querySelectorAll("[data-view-control]"));
  bindViewTabControls(controls, (button) =>
    activate(button.dataset.viewControl.slice("plugin-".length), true),
  );
}
