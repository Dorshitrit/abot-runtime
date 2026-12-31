import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { pluginTitle, toolDescription, toolTitle } from "./identity.js";

export function pluginMasterIsEnabled(plugin) {
  if (typeof plugin.pluginEnabled === "boolean") return plugin.pluginEnabled;
  return plugin.selectedCapabilityCount > 0;
}

function capabilityBlockReason(plugin, capability) {
  if (capability.blockedReason) return capability.blockedReason;
  if (plugin.blockedByGlobalPolicy)
    return "Blocked by the global plugin policy.";
  if (!pluginMasterIsEnabled(plugin))
    return "Enable this plugin before changing individual tools.";
  if (capability.blockedByPolicy)
    return "Blocked by an existing plugin policy rule.";
  return "";
}

function renderSwitch({ label, checked, disabled, binding, reasonId }) {
  return `<label class="plugin-capability-switch">
    <input type="checkbox" role="switch" ${binding}
      aria-label="${escapeAttribute(label)}" ${reasonId ? `aria-describedby="${escapeAttribute(reasonId)}"` : ""}
      ${checked ? "checked" : ""} ${disabled ? "disabled" : ""} />
    <span aria-hidden="true"></span>
  </label>`;
}

export function renderPluginSwitch(plugin, busy) {
  const enabled = pluginMasterIsEnabled(plugin);
  const toggle = renderSwitch({
    label: `${enabled ? "Disable" : "Enable"} ${plugin.id}`,
    binding: `data-plugin-toggle="${escapeAttribute(plugin.id)}" data-plugin-enabled="${!enabled}"`,
    checked: enabled,
    disabled: busy || plugin.blockedByGlobalPolicy,
  });
  return `<div class="plugin-master"><span>${enabled ? "Enabled" : "Disabled"}</span>${toggle}</div>`;
}

function renderCapabilityRow(plugin, capability, busy, sharedReasonId) {
  const reason = capabilityBlockReason(plugin, capability);
  const reasonId = sharedReasonId || `plugin-tool-policy-${encodeURIComponent(plugin.id)}-${encodeURIComponent(capability.id)}`;
  const toggle = renderSwitch({
    label: `${capability.id} in ${plugin.id}`,
    binding: `data-plugin-capability-toggle="${escapeAttribute(capability.id)}" data-plugin-parent="${escapeAttribute(plugin.id)}"`,
    reasonId: reason ? reasonId : "",
    checked: capability.enabled === true && !reason,
    disabled: busy || Boolean(reason),
  });
  const title = toolTitle(plugin, capability);
  const description = toolDescription(plugin, capability);
  return `<li class="plugin-capability-row">
    <div class="plugin-capability-copy">
      <div class="plugin-tool-name"><strong>${escapeHtml(title)}</strong>
        ${title !== capability.id ? `<code>${escapeHtml(capability.id)}</code>` : ""}
      </div>
      <p class="plugin-capability-description" title="${escapeAttribute(capability.description || description)}">${escapeHtml(description)}</p>
      ${reason && !sharedReasonId ? `<p class="plugin-capability-policy" id="${escapeAttribute(reasonId)}">${escapeHtml(reason)}</p>` : ""}
    </div>
    ${toggle}
  </li>`;
}

function sharedBlockReason(plugin, tools) {
  if (!tools.length) return "";
  const reason = capabilityBlockReason(plugin, tools[0]);
  if (!reason || !tools.every((tool) => capabilityBlockReason(plugin, tool) === reason)) return "";
  if (plugin.blockedByGlobalPolicy || pluginMasterIsEnabled(plugin)) return reason;
  return `Enable ${pluginTitle(plugin)} to choose its tools.`;
}

export function renderCapabilities(plugin, busy) {
  const tools = plugin.capabilities || [];
  const reason = sharedBlockReason(plugin, tools);
  const reasonId = reason ? "plugin-tools-reason" : "";
  const rows = tools.map((tool) => renderCapabilityRow(plugin, tool, busy, reasonId));
  return `${reason ? `<p class="plugin-policy-note" id="${reasonId}">${escapeHtml(reason)}</p>` : ""}
    <ul class="plugin-capability-list" data-plugin-tools-scroll="${escapeAttribute(plugin.id)}">
      ${rows.join("") || '<li class="plugin-capability-empty">This plugin does not expose any tools.</li>'}
    </ul>`;
}
