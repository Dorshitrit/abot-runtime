import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { profileProtectionReason, profileUsageLabels } from "./profile-usage.js";
import { renderMemoryIcon } from "./icons.js";
import { mountMemoryDialog } from "./memory-dialog.js";

export function savedEmbeddingProfiles(status) {
  return Array.isArray(status?.embeddingProfiles) ? status.embeddingProfiles : [];
}

export function selectedEmbeddingProfile(state) {
  return savedEmbeddingProfiles(state.status).find((profile) => profile.id === state.selectedProfileId);
}

export function hasSavedEmbeddingProvider(state, profile) {
  return state.status?.providers?.some((provider) => provider.id === profile.providerId) === true;
}

export function hasUnavailableSelectedEmbeddingProfile(state) {
  const profile = selectedEmbeddingProfile(state);
  if (!profile) return false;
  return !hasSavedEmbeddingProvider(state, profile);
}

export function matchingSelectedEmbeddingProfile(state, providerId, model) {
  const profile = selectedEmbeddingProfile(state);
  if (profile?.providerId !== providerId) return undefined;
  if (profile.model !== model) return undefined;
  return profile;
}

function renderProfileRow(state, profile, canRemove) {
  const selected = profile.id === state.selectedProfileId;
  const protection = profileProtectionReason(state, profile.id);
  const available = hasSavedEmbeddingProvider(state, profile);
  const confirming = state.removingProfileId === profile.id;
  const provider = state.status?.providers?.find((entry) => entry.id === profile.providerId);
  const usage = profileUsageLabels(state, profile.id);
  const badge = usage.length ? `<small class="embedding-profile-badge">${usage.join(" · ")}</small>` : "";
  const busy = state.busy ? "disabled" : "";
  const removeDisabled = state.busy || protection ? "disabled" : "";
  const removeTitle = protection || "Remove this saved profile";
  const remove = canRemove ? `<button type="button" class="memory-icon-button embedding-profile-remove"
    data-memory-remove-profile="${escapeAttribute(profile.id)}"
    aria-label="Remove ${escapeAttribute(profile.label)}"
    ${removeDisabled}
    title="${removeTitle}">${renderMemoryIcon("delete")}</button>` : "";
  const confirmation = confirming ? `<div class="embedding-profile-confirm" role="group" aria-label="Confirm profile removal">
    <p>Remove this saved profile? Stored memories and the connection will stay.</p>
    <button type="button" data-memory-confirm-remove="${escapeAttribute(profile.id)}" ${busy}>Remove profile</button>
    <button type="button" data-memory-cancel-remove ${busy}>Cancel</button>
  </div>` : "";
  return `<article class="embedding-profile-row">
    <button type="button" class="embedding-profile-select"
      data-memory-saved-profile="${escapeAttribute(profile.id)}" aria-pressed="${selected}"
      ${state.busy || !available ? "disabled" : ""}>
      ${renderMemoryIcon(selected ? "selected" : "unselected")}
      <span class="embedding-profile-info">
        <strong dir="auto">${escapeHtml(profile.label)}</strong>
        <span title="${escapeAttribute(provider?.type || profile.providerId)}">${escapeHtml(profile.model)} · ${escapeHtml(profile.providerId)}</span>
        ${!available ? '<span>Connection unavailable</span>' : ""}
        ${selected && protection && canRemove && state.status?.profileId !== profile.id ? `<span>${escapeHtml(protection)}</span>` : ""}
      </span>
      ${badge}
    </button>
    ${remove}
    ${confirmation}
  </article>`;
}

export function renderSavedEmbeddingProfiles(state, canRemove) {
  const profiles = savedEmbeddingProfiles(state.status);
  const newProfile = selectedEmbeddingProfile(state)
    ? `<button type="button" data-memory-new-profile aria-haspopup="dialog" ${state.busy ? "disabled" : ""}>${renderMemoryIcon("add")}New profile</button>`
    : "";
  return `<section class="embedding-profiles" aria-label="Saved embedding profiles">
    <div class="embedding-profiles-heading"><div><h3>Embedding profiles</h3>
      <p>Each profile pairs a connection with an embedding model. Choose one for Memory or use it separately in Resources.</p></div>
      ${newProfile}
    </div>
    ${profiles.map((profile) => renderProfileRow(state, profile, canRemove)).join("")}
    ${profiles.length ? "" : '<p class="embedding-profile-empty">No saved profiles yet. Create your first one below.</p>'}
  </section>`;
}

export function hasOpenProfileDraft(state) {
  if (!state.profileDraft) return false;
  if (state.profileDraft.environmentId !== state.environmentId) return false;
  return !selectedEmbeddingProfile(state);
}

export function bindSavedEmbeddingProfiles({ state, onSelected, onRemove, onChange }) {
  if (!hasOpenProfileDraft(state)) state.profileDraft = null;
  mountMemoryDialog(state.root, () => {
    if (state.busy || !state.profileDraft) return;
    state.selectedProfileId = state.profileDraft.previousProfileId;
    state.profileLabel = selectedEmbeddingProfile(state)?.label || "";
    state.profileDraft = null;
    onSelected();
    state.root.querySelector("[data-memory-new-profile]")?.focus();
  });
  state.root.querySelectorAll("[data-memory-saved-profile]").forEach((button) => {
    button.addEventListener("click", () => {
      if (state.busy) return;
      const profile = savedEmbeddingProfiles(state.status).find((entry) => entry.id === button.dataset.memorySavedProfile);
      if (!profile || !hasSavedEmbeddingProvider(state, profile)) return;
      state.selectedProfileId = profile.id;
      state.profileLabel = profile.label;
      state.removingProfileId = "";
      onSelected();
    });
  });
  state.root.querySelector("[data-memory-new-profile]")?.addEventListener("click", () => {
    if (state.busy) return;
    state.profileDraft = { previousProfileId: state.selectedProfileId, environmentId: state.environmentId };
    state.selectedProfileId = "";
    state.profileLabel = "";
    state.removingProfileId = "";
    onSelected();
  });
  state.root.querySelector("[data-memory-profile-label]")?.addEventListener?.("input", (event) => {
    state.profileEdited = true;
    state.profileLabel = event.target.value;
  });
  state.root.querySelectorAll("[data-memory-remove-profile]").forEach((button) => {
    button.addEventListener("click", () => {
      if (state.busy || profileProtectionReason(state, button.dataset.memoryRemoveProfile)) return;
      state.removingProfileId = button.dataset.memoryRemoveProfile;
      onChange();
    });
  });
  state.root.querySelector("[data-memory-cancel-remove]")?.addEventListener("click", () => {
    if (state.busy) return;
    state.removingProfileId = "";
    onChange();
  });
  const confirm = state.root.querySelector("[data-memory-confirm-remove]");
  confirm?.addEventListener("click", () => {
    void onRemove(confirm.dataset.memoryConfirmRemove);
  });
}
