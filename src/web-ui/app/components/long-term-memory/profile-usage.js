// Memory settings are saved immediately. The running owner changes only after Apply.
export function hasPendingMemoryChange(state) {
  const saved = state.status;
  const active = state.usage?.active;
  if (!saved) return false;
  if (!active) return state.requiresRestart === true;
  if (saved.enabled !== active.enabled) return true;
  if (!saved.enabled) return false;
  return saved.profileId !== active.profileId ||
    Boolean(saved.emitClientEvents) !== Boolean(active.emitClientEvents);
}

// The running Resources picker uses the profile catalog from its last restart.
export function hasPendingProfileChange(state) {
  const saved = state.status?.embeddingProfiles;
  const available = state.usage?.availableProfileIds;
  if (!Array.isArray(saved) || !Array.isArray(available)) return false;
  if (saved.length !== available.length) return true;
  const ids = new Set(available);
  return saved.some(profile => !ids.has(profile.id));
}

function isActive(state, id) {
  return state.usage?.active?.enabled && state.usage.active.profileId === id;
}

function usedByResources(state, id) {
  return state.usage?.resourceProfileIds?.includes(id);
}

export function profileProtectionReason(state, id) {
  if (state.status?.profileId === id)
    return "Choose another memory profile before removing this one.";
  if (isActive(state, id))
    return "Restart with the new memory settings before removing this profile.";
  if (usedByResources(state, id))
    return "Choose another profile or clear this one in Resources → Settings in every environment first.";
  if (state.usage?.resourcesVerified === false)
    return "Cannot verify which profiles Resources uses. Refresh before removing this profile.";
  return "";
}

export function profileUsageLabels(state, id) {
  const labels = [];
  if (isActive(state, id)) labels.push("Active memory");
  if (state.status?.profileId === id && !isActive(state, id)) {
    if (!state.status.enabled) labels.push("Memory off");
    else labels.push(hasPendingMemoryChange(state) ? "After restart" : "Memory");
  }
  if (usedByResources(state, id)) labels.push("Resources");
  return labels;
}
