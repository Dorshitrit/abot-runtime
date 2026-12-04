import { modelProviderTraits, supportsProviderPromptCache } from "../../lib/model-provider-traits.js";

export function setupPromptCacheState(model = {}) {
  return { promptCache: model.promptCache };
}

export function updateSetupPromptCacheField(state, field, value) {
  if (field !== "prompt-cache") return false;
  state.promptCache = value === true;
  return true;
}

export function setupPromptCacheInput(provider, enabled) {
  if (!supportsProviderPromptCache(provider)) return {};
  if (enabled === undefined) return {};
  return { promptCache: enabled === true };
}

export function renderSetupPromptCacheField(state, readonly = false) {
  const providerType = state.providerType || state.provider;
  if (!supportsProviderPromptCache(providerType)) return "";
  const checked = state.promptCache === true ? "checked" : "";
  const disabled = readonly ? "disabled" : "";
  return '<label class="runtime-setup-field runtime-setup-reasoning-toggle"><span class="runtime-setup-reasoning-toggle-label"><input type="checkbox" data-runtime-setup-field="prompt-cache" ' + checked + ' ' + disabled + ' /> Optimize prompt caching</span><small>' + modelProviderTraits(providerType).promptCacheHelp + '</small></label>';
}
