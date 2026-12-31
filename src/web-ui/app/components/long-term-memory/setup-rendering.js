import { canDiscoverEmbeddingModels, manualEmbeddingModelHint } from "../../lib/embedding-model-discovery.js";
import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { hasOpenProfileDraft, renderSavedEmbeddingProfiles, selectedEmbeddingProfile } from "./saved-embedding-profiles.js";
import { hasPendingMemoryChange, hasPendingProfileChange } from "./profile-usage.js";
import { renderModelChoices } from "../runtime-setup/model-choices.js";
import { renderMemoryDialog } from "./memory-dialog.js";

export function renderMemorySetup(options) {
  const { state, canSave, canRemove } = options;
  if (!state.status && state.error) {
    return `<section class="memory-setup-card">${feedbackMarkup(state)}
      <button type="button" data-memory-action="refresh">Refresh memory settings</button>
    </section>`;
  }
  const savedSelection = canSave && Boolean(selectedEmbeddingProfile(state));
  const creatingProfile = canSave && !savedSelection;
  const busy = state.busy ? "disabled" : "";
  const enabled = state.status?.enabled === true;
  const profiles = canSave ? renderSavedEmbeddingProfiles(state, canRemove) : "";
  const provider = state.status?.providers?.find(entry => entry.id === options.selectedProvider);
  const canDiscover = !savedSelection && canDiscoverEmbeddingModels(provider?.type);
  const editorOptions = { ...options, canDiscover, modelHint: manualEmbeddingModelHint(provider?.type) };
  const fields = renderProfileFields(editorOptions, savedSelection);
  const editor = hasOpenProfileDraft(state)
    ? renderProfileDialog(editorOptions, fields, busy)
    : renderProfileSettings(editorOptions, { fields, creatingProfile, busy, enabled });
  return `<section class="memory-setup-card" aria-busy="${Boolean(state.busy)}">
    ${renderPendingChange(options, busy)}
    ${profiles}
    ${editor}
  </section>`;
}

function renderPendingChange({ state, canReview }, busy) {
  const memory = hasPendingMemoryChange(state);
  const profiles = hasPendingProfileChange(state);
  if (!memory && !profiles) return "";
  const active = state.usage?.active;
  let heading = memory ? "Restart to apply memory settings" : "Restart to update profiles in Resources";
  if (active?.enabled && !state.status.enabled) heading = "Memory is on until restart";
  if (active?.enabled === false && state.status.enabled) heading = "Memory is off until restart";
  const action = canReview
    ? `<button type="button" class="primary-button" data-memory-action="review-restart" ${busy}>Review &amp; restart</button>`
    : "";
  return `<div class="memory-setup-pending">
    <div role="status"><strong>${heading}</strong>
      ${memory && profiles ? "<p>Restarting also updates the profile list in Resources.</p>" : ""}
      <p>System will apply all saved changes across environments. You can restart later.</p>
    </div>${action}
  </div>`;
}

function renderProfileFields({ state, selectedProvider, selectedModel, canSave, canDiscover, modelHint }, savedSelection) {
  const status = state.status || {};
  const providers = Array.isArray(status.providers) ? status.providers : [];
  const disabled = state.busy || savedSelection ? "disabled" : "";
  const placeholder = canDiscover ? "Enter a model ID or discover models" : "Enter an embedding model ID";
  const autofocus = hasOpenProfileDraft(state) ? "autofocus" : "";
  return `<div class="memory-setup-fields" ${savedSelection ? "hidden" : ""}>
    ${canSave ? `<label class="embedding-profile-name"><span>Profile name</span>
      <input data-memory-profile-label value="${escapeAttribute(state.profileLabel)}" placeholder="Local embeddings" ${autofocus} ${disabled} /></label>` : ""}
    <label><span>Connection</span><select data-memory-provider ${disabled}>${providerOptions(providers, selectedProvider)}</select></label>
    <label><span>Embedding model</span>
      <input data-memory-model value="${escapeAttribute(selectedModel)}" placeholder="${placeholder}" ${disabled} />
      ${modelHint ? `<small>${escapeHtml(modelHint)}</small>` : ""}
    </label>
    ${canSave ? '<small>Saving a profile does not enable memory or contact the provider.</small>' : ""}
  </div>${!canDiscover ? "" : renderModelChoices({
    field: "memory-choice", models: state.models, selected: selectedModel,
    label: "Available embedding models", disabled: Boolean(disabled),
  })}`;
}

function renderProfileDialog(options, fields, busy) {
  return renderMemoryDialog({
    title: "New embedding profile",
    titleId: "newEmbeddingProfileTitle",
    busy: Boolean(busy),
    content: `<div class="memory-dialog-body">
      ${fields}
      ${feedbackMarkup(options.state)}
      <footer class="memory-dialog-actions">
        <button type="button" data-memory-dialog-close ${busy}>Cancel</button>
        ${renderSetupActions(options, true, busy)}
      </footer>
    </div>`,
  });
}

function renderProfileSettings(options, { fields, creatingProfile, busy, enabled }) {
  const { state, emitClientEvents } = options;
  const pending = hasPendingMemoryChange(state);
  const active = state.usage?.active;
  const profile = selectedEmbeddingProfile(state);
  const switchTarget = profile && (!active?.enabled || active.profileId !== profile.id);
  const warning = switchTarget && !(pending && state.status.profileId === profile.id && enabled)
    ? `<p class="memory-profile-notice">Testing sends a sample to <bdi>${escapeHtml(profile.providerId)}</bdi>. After restart, ABot may send saved memory text there to rebuild the search index. Resources keeps its own selection.</p>`
    : "";
  let status = pending ? "" : '<span role="status" aria-label="Memory Disabled">Memory is off</span>';
  if (enabled) {
    const label = active?.enabled === false ? "Keep memory off" : "Disable memory";
    status = `<button type="button" data-memory-action="disable" ${busy}>${label}</button>`;
  }
  return `${fields}
    ${creatingProfile ? "" : renderEventsSwitch(emitClientEvents, busy)}
    ${warning}
    <div class="memory-setup-footer">
      ${status}
      <div class="memory-setup-actions">${renderSetupActions(options, creatingProfile, busy)}</div>
    </div>
    ${feedbackMarkup(options.state)}`;
}

function renderEventsSwitch(emitClientEvents, busy) {
  return `<label class="memory-events-toggle">
      <span><strong>Show memory activity</strong><span>Show when ABot uses memory in a conversation.</span></span>
      <span class="plugin-capability-switch"><input data-memory-events type="checkbox" role="switch"
        aria-label="Show memory activity" ${emitClientEvents ? "checked" : ""} ${busy} /><span aria-hidden="true"></span></span>
    </label>`;
}

function renderSetupActions({ state, canAddConnection, canDiscover }, creatingProfile, busy) {
  const saveLabel = state.busy === "save-profile" ? "Saving…" : "Save profile";
  const current = state.status?.enabled && state.status.profileId === state.selectedProfileId;
  let enableLabel = state.status?.enabled ? "Test &amp; switch profile" : "Test &amp; enable memory";
  if (current) enableLabel = "Test &amp; save settings";
  if (state.busy === "enable") enableLabel = "Testing connection…";
  const enableStyle = current && hasPendingMemoryChange(state) ? "" : "primary-button";
  const submit = creatingProfile
    ? `<button type="button" class="primary-button" data-memory-action="save-profile" ${busy}>${saveLabel}</button>`
    : `<button type="button" class="${enableStyle}" data-memory-action="enable" ${busy}>${enableLabel}</button>`;
  return `${canDiscover ? `<button type="button" data-memory-action="discover" ${busy}>Discover models</button>` : ""}
    ${canAddConnection ? `<button type="button" data-memory-action="add-connection" ${busy}>Add connection</button>` : ""}
    ${submit}`;
}

function providerOptions(providers, selectedProvider) {
  const options = providers.map((provider) => `<option value="${escapeAttribute(provider.id)}" ${provider.id === selectedProvider ? "selected" : ""}>${escapeHtml(provider.id)}${provider.id !== provider.type ? " · " + escapeHtml(provider.type) : ""}</option>`);
  if (!providers.some((provider) => provider.id === selectedProvider)) {
    options.unshift(`<option value="${escapeAttribute(selectedProvider)}" selected>${escapeHtml(selectedProvider || "Choose a connection")}${selectedProvider ? " (unavailable)" : ""}</option>`);
  }
  return options.join("");
}

function feedbackMarkup(state) {
  if (state.error) return `<p class="memory-setup-feedback error-text" role="alert">${escapeHtml(state.error)}</p>`;
  if (state.message) return `<p class="memory-setup-feedback" role="status">${escapeHtml(state.message)}</p>`;
  return "";
}
