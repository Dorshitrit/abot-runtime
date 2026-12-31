import { renderPluginUpdateAction, renderUpdateCheck } from "./update-rendering.js";
import { isPluginPlatformUnavailable, renderPluginPlatformNotice } from "./compatibility.js";
import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { pluginTitle, pluginDescription, renderPluginIcon } from "./identity.js";
import { pluginMasterIsEnabled, renderCapabilities, renderPluginSwitch } from "./tool-controls.js";

function selectionLabel(plugin) {
  if (!pluginMasterIsEnabled(plugin)) return "Off";
  if (plugin.selectedCapabilityCount === 0) return "No tools selected";
  return `${plugin.selectedCapabilityCount} of ${plugin.capabilityCount} capabilities selected`;
}

function pluginMark(plugin) {
  return `<span class="plugin-icon">${renderPluginIcon(plugin)}</span>`;
}

function renderPluginChoice(plugin, selected, updates) {
  const title = pluginTitle(plugin);
  const count = pluginMasterIsEnabled(plugin)
    ? `${plugin.selectedCapabilityCount}/${plugin.capabilityCount}`
    : "Off";
  const update = updates?.entries?.get(plugin.id);
  const unavailable = isPluginPlatformUnavailable(plugin.compatibility);
  return `<button type="button" data-plugin-tools-open="${escapeAttribute(plugin.id)}"
      aria-pressed="${plugin === selected}" aria-controls="plugin-details"
      title="${escapeAttribute(plugin.id)}" data-plugin-state="${escapeAttribute(plugin.state)}">
    ${pluginMark(plugin)}
    <span class="plugin-list-title">${escapeHtml(title)}
      ${unavailable ? '<small>Unavailable on this host</small>' : ""}
      ${update?.status === "available" ? '<small>Update available</small>' : ""}
    </span>
    <span class="plugin-count" aria-hidden="true">${escapeHtml(count)}</span>
    <span class="sr-only">${escapeHtml(selectionLabel(plugin))}</span>
  </button>`;
}

function renderPluginDetails(plugin, { busy, canConfigure, canRemove, updates }) {
  const id = escapeAttribute(plugin.id);
  const title = pluginTitle(plugin);
  const description = pluginDescription(plugin);
  const configure = canConfigure && plugin.configurable;
  const remove = canRemove && plugin.removable;
  return `<section class="plugin-details" id="plugin-details" data-plugin-tools-panel="${id}" aria-labelledby="plugin-title">
    <button type="button" class="plugin-back" data-plugin-tools-back="${id}">
      <svg aria-hidden="true" viewBox="0 0 24 24"><path d="m10 5-7 7 7 7M3 12h18"/></svg>All plugins
    </button>
    <header class="plugin-heading">
      ${pluginMark(plugin)}
      <div><h2 id="plugin-title">${escapeHtml(title)}</h2>
        <div class="plugin-version">${escapeHtml(plugin.id)}${plugin.version ? ` · v${escapeHtml(plugin.version)}` : ""}</div>
      </div>
      ${renderPluginSwitch(plugin, busy)}
    </header>
    <p class="plugin-description" title="${escapeAttribute(plugin.description || description)}">${escapeHtml(description)}</p>
    ${renderPluginPlatformNotice(plugin.compatibility)}
    <div class="plugin-tools-heading">
      <h3>Tools <small>${escapeHtml(String(plugin.capabilityCount ?? 0))}</small></h3>
      ${configure ? `<button type="button" data-plugin-configure="${id}" aria-haspopup="dialog" ${busy ? "disabled" : ""}>Settings</button>` : ""}
    </div>
    ${renderCapabilities(plugin, busy)}
    ${renderPluginUpdateAction(plugin, updates, busy)}
    ${remove ? `<button type="button" data-plugin-remove="${id}" aria-label="Remove ${id}" ${busy ? "disabled" : ""}>Remove plugin</button>` : ""}
  </section>`;
}

function globalPolicyMessage(selection) {
  if (selection?.enabled === false) {
    return "Plugins are disabled globally. Turn on plugins.enabled in the runtime configuration file before enabling individual plugins.";
  }
  if (selection?.deny?.includes("*")) {
    return "The global deny rule blocks every plugin. Review plugins.deny in the runtime configuration file before enabling individual plugins.";
  }
  return "";
}

function renderInstalledPlugins(plugins, options) {
  const { busy, selectedPluginId, showDetails, updates } = options;
  if (!plugins.length) {
    return `<div class="empty-state compact">${busy ? "Loading installed plugins..." : "No installed plugins found."}</div>`;
  }
  const selected = plugins.find((entry) => entry.id === selectedPluginId) ?? plugins[0];
  return `<div class="plugin-layout" data-show-details="${Boolean(showDetails)}">
    <div class="plugin-list" role="group" aria-label="Installed plugins">
      ${plugins.map((plugin) => renderPluginChoice(plugin, selected, updates)).join("")}
    </div>
    ${renderPluginDetails(selected, options)}
  </div>`;
}

export function renderPluginManager(options) {
  const { snapshot, busy, error, message, updates } = options;
  const globalMessage = globalPolicyMessage(snapshot?.selection);
  return `<section class="plugin-manager" aria-label="Installed plugins" aria-busy="${Boolean(busy)}">
    ${globalMessage ? `<p class="plugin-policy-note">${escapeHtml(globalMessage)}</p>` : ""}
    <div class="plugin-manager-status ${error ? "error-text" : ""}" role="${error ? "alert" : "status"}" aria-live="polite">${escapeHtml(error || message || "")}</div>
    ${renderInstalledPlugins(snapshot?.plugins || [], options)}
    ${renderUpdateCheck(updates, busy)}
    <div class="plugin-application-note">
      <span>Showing saved configuration. Apply changes or restart Runtime to use it.</span>
      <button type="button" data-plugin-refresh aria-label="Refresh plugins" title="Refresh plugins" ${busy ? "disabled" : ""}>
        <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2 6M20 4v7h-7"/></svg>
      </button>
    </div>
  </section>`;
}
