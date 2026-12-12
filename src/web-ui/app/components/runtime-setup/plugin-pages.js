import { renderPluginPlatformNotice } from "../plugins/compatibility.js";
import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";

export const pluginsPerPage = 3;

export function isOnboardingPluginSelected(plugin) {
  return plugin.pluginEnabled && !plugin.blockedByGlobalPolicy && plugin.selectedCapabilityCount > 0;
}

export function pluginBlockReason(plugin, capability) {
  if (capability?.blockedReason) return capability.blockedReason;
  if (plugin.blockedByGlobalPolicy) return "Blocked by the global plugin policy.";
  if (capability && !plugin.pluginEnabled) return "Enable this plugin to choose individual tools.";
  return capability?.blockedByPolicy ? "Blocked by an existing plugin policy rule." : "";
}

function renderChoice(plugin, capability, busy) {
  const reason = pluginBlockReason(plugin, capability);
  const enabled = capability ? capability.enabled : plugin.pluginEnabled;
  const id = capability?.id || plugin.id;
  const description = capability?.description ?? plugin.description;
  const version = !capability && plugin.version ? `<small class="runtime-plugin-version">v${escapeHtml(plugin.version)}</small>` : "";
  return `<label class="runtime-plugin-choice${capability ? "" : " runtime-plugin-master"}">
    <input type="checkbox" data-runtime-plugin-toggle="${escapeAttribute(plugin.id)}" ${capability ? `data-runtime-capability="${escapeAttribute(capability.id)}"` : ""} ${enabled && !reason ? "checked" : ""} ${busy || reason ? "disabled" : ""} />
    <span><span class="runtime-plugin-name"><strong>${escapeHtml(id)}</strong>${version}</span>${description ? `<small class="runtime-plugin-description">${escapeHtml(description)}</small>` : ""}${reason ? `<small class="runtime-plugin-block">${escapeHtml(reason)}</small>` : ""}</span>
  </label>`;
}

function renderCard(plugin, { busy, nativeMemory, expanded }) {
  const capabilities = plugin.capabilities || [];
  const count = capabilities.length;
  const partSelected = plugin.selectedCapabilityCount > 0 && plugin.selectedCapabilityCount < count;
  const toolLabel = `View ${count} ${count === 1 ? "tool" : "tools"}`;
  const memoryNote = nativeMemory && plugin.id === "memory"
    ? '<p class="runtime-plugin-memory-note">Built-in memory is enabled. This separate plugin is optional.</p>' : "";
  return `<li class="runtime-plugin-card">
    ${renderChoice(plugin, null, busy)}
    ${renderPluginPlatformNotice(plugin.compatibility)}${memoryNote}
    <details data-setup-plugin-tools="${escapeAttribute(plugin.id)}" ${expanded.has(plugin.id) ? "open" : ""}>
      <summary>${toolLabel}${partSelected ? ` · ${plugin.selectedCapabilityCount} selected` : ""}</summary>
      <ul class="runtime-plugin-capabilities" aria-label="${escapeAttribute(`Tools in ${plugin.id}`)}">${capabilities.map((capability) => `<li>${renderChoice(plugin, capability, busy)}</li>`).join("")}</ul>
    </details>
  </li>`;
}

function selectionCount(count) {
  return `${count} ${count === 1 ? "plugin" : "plugins"} selected`;
}

export function renderPluginPicker(plugins, page, options) {
  if (!plugins.length) return `<div data-setup-plugins-picker>${options.loaded ? '<p class="runtime-setup-feedback">No bundled plugins available. You can continue to review.</p>' : ""}</div>`;
  const start = page * pluginsPerPage;
  const batch = plugins.slice(start, start + pluginsPerPage);
  const totalPages = Math.ceil(plugins.length / pluginsPerPage);
  return `<div data-setup-plugins-picker>
    <div class="runtime-plugin-page-heading" role="status"><span>Plugins ${start + 1}–${start + batch.length} of ${plugins.length}</span><span>${selectionCount(plugins.filter(isOnboardingPluginSelected).length)}</span></div>
    <div class="runtime-plugin-page-track" aria-hidden="true">${Array.from({ length: totalPages }, (_, index) => `<i${index === page ? ' class="current"' : ""}></i>`).join("")}</div>
    <ul class="runtime-plugin-list">${batch.map((plugin) => renderCard(plugin, options)).join("")}</ul>
  </div>`;
}

export function renderPluginReview(plugins, { busy, nativeMemory, sandbox }) {
  const selected = plugins.filter(isOnboardingPluginSelected);
  const rows = selected.map((plugin) => `<li data-setup-plugin-review-id="${escapeAttribute(plugin.id)}">
    <div><strong>${escapeHtml(plugin.id)}</strong><small>${plugin.selectedCapabilityCount} of ${plugin.capabilities.length} tools selected</small>${renderPluginPlatformNotice(plugin.compatibility)}</div>
    <button type="button" class="runtime-setup-secondary" data-runtime-setup-action="plugins-edit" data-plugin-id="${escapeAttribute(plugin.id)}" aria-label="${escapeAttribute(`Edit ${plugin.id}`)}" ${busy ? "disabled" : ""}>Edit</button>
  </li>`).join("");
  return `<div data-setup-plugins-review><p class="runtime-plugin-review-count">${selectionCount(selected.length)}</p>
    ${selected.length ? `<ul class="runtime-plugin-review-list">${rows}</ul>` : '<p class="runtime-setup-feedback">You can enable plugins later in Settings.</p>'}
    ${nativeMemory ? '<p class="runtime-plugin-memory-note">Built-in memory is enabled from the Embedding step.</p>' : ""}
    ${sandbox}</div>`;
}

export function renderPluginFooter({ review, lastPage, disabled, canContinue, hasComputerStep }) {
  const backLabel = review ? "Back to plugins" : "Back";
  const nextStepLabel = hasComputerStep ? "Continue to Computer →" : "Continue to Ready →";
  const browseLabel = lastPage ? "Review selection →" : "Next plugins →";
  const gate = disabled || !canContinue ? "disabled" : "";
  return `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="back" ${disabled ? "disabled" : ""}>${backLabel}</button>
    <div class="runtime-setup-footer-actions">${!review && !lastPage ? `<button type="button" class="runtime-plugin-skip" data-runtime-setup-action="plugins-review" ${gate}>Skip to review</button>` : ""}
    <button type="submit" class="runtime-setup-action" ${gate}>${review ? nextStepLabel : browseLabel}</button></div>`;
}
