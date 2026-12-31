import {
  bindSavedEmbeddingProfiles,
  matchingSelectedEmbeddingProfile,
  hasUnavailableSelectedEmbeddingProfile,
  savedEmbeddingProfiles,
  selectedEmbeddingProfile,
} from "./long-term-memory/saved-embedding-profiles.js";
import { hasPendingMemoryChange, hasPendingProfileChange, profileProtectionReason, profileUsageLabels } from "./long-term-memory/profile-usage.js";
import { syncModelChoices } from "./runtime-setup/model-choices.js";
import { renderMemorySetup } from "./long-term-memory/setup-rendering.js";
import { describeEmbeddingModelDiscovery } from "../lib/embedding-model-discovery.js";
import { textOf } from "../lib/text-format.js";

export function createLongTermMemorySetup({
  getEnvironmentId = () => "",
  loadStatus,
  discoverModels,
  enableMemory,
  saveProfile,
  removeProfile,
  disableMemory,
  recordControlEvent,
  beginRuntimeMutation = () => true,
  refreshRuntimeConfig = async () => true,
  endRuntimeMutation = () => {},
  onAddConnection,
  onReviewRestart,
  onPendingChange = () => {},
  onEnvironmentChanged = () => {},
}) {
  const state = {
    root: null,
    status: null,
    usage: null,
    requiresRestart: false,
    selectedProfileId: "",
    removingProfileId: "",
    profileLabel: "",
    profileEdited: false,
    modelFromCatalog: false,
    models: [],
    busy: "",
    message: "",
    error: "",
    loadRevision: 0,
    actionRevision: 0,
    environmentId: "",
  };

  function mount(root) {
    state.root = root;
    render();
  }

  function resetProfileEdits() {
    state.profileEdited = false;
    state.modelFromCatalog = false;
    state.models = [];
  }

  function shouldAdoptProfile() {
    if (!saveProfile || !state.status?.profileId) return false;
    if (state.profileDraft || state.profileEdited) return false;
    return !selectedEmbeddingProfile(state);
  }

  async function load(options = {}) {
    const revision = ++state.loadRevision;
    state.actionRevision += 1;
    const environmentId = getEnvironmentId();
    const environmentChanged = state.environmentId !== environmentId;
    if (environmentChanged) {
      onEnvironmentChanged();
      state.environmentId = environmentId;
      state.status = null;
      state.usage = null;
      state.requiresRestart = false;
      state.selectedProfileId = "";
      state.removingProfileId = "";
      state.profileLabel = "";
    }
    state.busy = "status";
    clearFeedback();
    const preserveInputs = !environmentChanged && options.preserveInputs !== false;
    if (!preserveInputs) {
      state.profileDraft = null;
      resetProfileEdits();
    }
    render({ preserveInputs });
    try {
      const payload = await loadStatus(environmentId);
      if (
        revision !== state.loadRevision ||
        environmentId !== getEnvironmentId()
      ) {
        return false;
      }
      const hadStatus = Boolean(state.status);
      state.usage = payload.usage;
      state.requiresRestart = false;
      state.status = payload.status || null;
      onPendingChange(hasPendingMemoryChange(state) || hasPendingProfileChange(state));
      if (!preserveInputs || !hadStatus || shouldAdoptProfile()) {
        resetProfileEdits();
        state.selectedProfileId = state.status?.profileId || "";
        state.profileLabel = selectedEmbeddingProfile(state)?.label || "";
      }
      return true;
    } catch (error) {
      if (
        revision !== state.loadRevision ||
        environmentId !== getEnvironmentId()
      ) {
        return false;
      }
      if (options.afterRestart) {
        state.status = null;
        state.usage = null;
        state.requiresRestart = false;
      }
      state.error = errorMessage(error);
      return false;
    } finally {
      if (
        revision === state.loadRevision &&
        environmentId === getEnvironmentId()
      ) {
        state.busy = "";
        render({ preserveInputs });
      }
    }
  }

  function discardMissingModelChoice() {
    if (!state.modelFromCatalog || state.models.includes(currentModelValue())) return;
    const model = state.root?.querySelector("[data-memory-model]");
    if (model) model.value = "";
    state.modelFromCatalog = false;
  }

  async function discover() {
    if (state.busy) return;
    const providerId = selectedProviderId();
    if (!providerId) {
      showError("Choose a configured provider first.");
      return;
    }
    state.models = [];
    await runAction(
      "discover",
      (environmentId) => discoverModels(providerId, environmentId),
      (payload) => {
        Object.assign(state, describeEmbeddingModelDiscovery(payload.catalog));
      },
    );
  }

  async function enable() {
    if (state.busy) return;
    if (saveProfile && !selectedEmbeddingProfile(state)) {
      showError("Save the profile before testing and enabling memory.");
      return;
    }
    if (hasUnavailableSelectedEmbeddingProfile(state)) {
      showError("This saved profile's provider is unavailable. Choose an available profile or connection.");
      return;
    }
    const providerId = selectedProviderId();
    const model = textOf(
      state.root?.querySelector("[data-memory-model]")?.value,
    ).trim();
    if (!providerId || !model) {
      showError("Choose a provider and enter an embedding model ID.");
      return;
    }
    const emitClientEvents =
      state.root?.querySelector("[data-memory-events]")?.checked === true;
    await runRuntimeMutation(
      "enable",
      (environmentId) =>
        enableMemory(
          {
            providerId,
            model,
            emitClientEvents,
            ...(matchingSelectedEmbeddingProfile(state, providerId, model)
              ? { profileId: state.selectedProfileId }
              : {}),
          },
          environmentId,
        ),
      (payload) => {
        state.status = payload.status || null;
        state.selectedProfileId = state.status?.profileId || state.selectedProfileId;
        state.message = "Connection test passed. Memory settings saved.";
        recordResult("Long-term memory enabled", payload);
      },
    );
  }

  async function saveEmbeddingProfile() {
    if (!saveProfile || state.busy || selectedEmbeddingProfile(state)) return;
    if (hasUnavailableSelectedEmbeddingProfile(state)) {
      showError("This saved profile's provider is unavailable. Choose an available profile or connection.");
      return;
    }
    const providerId = selectedProviderId();
    const model = currentModelValue();
    const label = state.profileLabel.trim();
    if (!providerId || !model || !label) {
      showError("Choose a provider, enter a model ID and give the profile a name.");
      return;
    }
    await runRuntimeMutation(
      "save-profile",
      (environmentId) => saveProfile({ providerId, model, label }, environmentId),
      (payload) => {
        state.status = payload.status || null;
        resetProfileEdits();
        state.selectedProfileId = payload.profileId || "";
        state.profileLabel = selectedEmbeddingProfile(state)?.label || label;
        state.message = "Embedding profile saved. The active memory configuration has not changed.";
        recordControlEvent({
          type: "control", name: "Embedding profile saved", tone: "done", summary: label,
        });
      },
    );
  }

  async function disable() {
    await runRuntimeMutation(
      "disable",
      (environmentId) => disableMemory(environmentId),
      (payload) => {
        state.status = payload.status || null;
        state.message = "Memory settings saved.";
        recordResult("Long-term memory disabled", payload);
      },
    );
  }

  async function addConnection() {
    if (state.busy || !onAddConnection) return;
    try {
      await onAddConnection({
        emitClientEvents:
          state.root?.querySelector("[data-memory-events]")?.checked ?? state.status?.emitClientEvents === true,
      });
    } catch {
      showError("Embedding connection setup could not be opened. Try again.");
    }
  }

  async function runRuntimeMutation(name, request, applyResult) {
    if (!beginRuntimeMutation()) {
      showError(
        "Save or reset configuration changes before changing memory settings.",
      );
      return false;
    }
    try {
      return await runAction(name, request, async (payload) => {
        if (typeof payload.restartRequired === "boolean") state.requiresRestart = payload.restartRequired;
        applyResult(payload);
        onPendingChange(hasPendingMemoryChange(state) || hasPendingProfileChange(state));
        await refreshRuntimeConfig();
      });
    } finally {
      endRuntimeMutation();
    }
  }

  async function runAction(name, request, applyResult) {
    const revision = ++state.actionRevision;
    const environmentId = getEnvironmentId();
    state.loadRevision += 1;
    state.busy = name;
    clearFeedback();
    render();
    try {
      const payload = await request(environmentId);
      if (
        revision !== state.actionRevision ||
        environmentId !== getEnvironmentId()
      ) {
        return false;
      }
      await applyResult(payload);
      return true;
    } catch (error) {
      if (
        revision !== state.actionRevision ||
        environmentId !== getEnvironmentId()
      ) {
        return false;
      }
      state.error = errorMessage(error);
      recordControlEvent({
        type: "control",
        name: "Long-term memory setup failed",
        tone: "failed",
        summary: state.error,
      });
      return false;
    } finally {
      if (
        revision === state.actionRevision &&
        environmentId === getEnvironmentId()
      ) {
        if (name === "discover") discardMissingModelChoice();
        state.busy = "";
        render();
      }
    }
  }

  function render(options = {}) {
    if (!state.root) return;
    const status = state.status || {};
    const profile = selectedEmbeddingProfile(state);
    const preserveInputs = options.preserveInputs !== false;
    const defaultProvider = profile?.providerId || status.providerId || status.providers?.[0]?.id || "";
    const defaultModel = profile?.model || (saveProfile ? "" : status.model || "");
    const selectedProvider = preserveInputs && !profile
      ? state.root.querySelector("[data-memory-provider]")?.value ?? defaultProvider
      : defaultProvider;
    const selectedModel = preserveInputs && !profile
      ? state.root.querySelector("[data-memory-model]")?.value ?? defaultModel
      : defaultModel;
    const emitClientEvents = preserveInputs
      ? state.root.querySelector("[data-memory-events]")?.checked ?? status.emitClientEvents === true
      : status.emitClientEvents === true;
    state.root.innerHTML = renderMemorySetup({
      state, selectedProvider, selectedModel, emitClientEvents,
      canSave: Boolean(saveProfile), canRemove: Boolean(removeProfile),
      canAddConnection: Boolean(onAddConnection),
      canReview: Boolean(onReviewRestart),
    });
    bindSavedEmbeddingProfiles({
      state,
      onSelected: () => {
        resetProfileEdits();
        clearFeedback();
        render({ preserveInputs: false });
      },
      onChange: render,
      onRemove: removeEmbeddingProfile,
    });
    bindActions();
  }

  async function removeEmbeddingProfile(profileId) {
    if (!removeProfile || state.busy) return;
    const protection = profileProtectionReason(state, profileId);
    if (protection) {
      showError(protection);
      return;
    }
    const profile = savedEmbeddingProfiles(state.status).find((entry) => entry.id === profileId);
    if (!profile || state.removingProfileId !== profileId) return;
    await runRuntimeMutation(
      "remove-profile",
      (environmentId) => removeProfile({ profileId }, environmentId),
      (payload) => {
        state.status = payload.status || null;
        state.removingProfileId = "";
        if (state.selectedProfileId === profileId) {
          state.selectedProfileId = state.status?.profileId || "";
          state.profileLabel = selectedEmbeddingProfile(state)?.label || "";
          render({ preserveInputs: false });
        }
        state.message = "Profile removed. Stored memories and connections are unchanged.";
        recordControlEvent({
          type: "control", name: "Embedding profile removed", tone: "done", summary: profile.label,
        });
      },
    );
  }

  function bindActions() {
    const model = state.root.querySelector("[data-memory-model]");
    const provider = state.root.querySelector("[data-memory-provider]");
    provider?.addEventListener?.("change", () => {
      state.profileEdited = true;
      state.modelFromCatalog = false;
      state.models = [];
      if (model) model.value = "";
      clearFeedback();
      render();
      state.root.querySelector("[data-memory-provider]")?.focus?.();
    });
    model?.addEventListener?.("input", () => {
      state.profileEdited = true;
      state.modelFromCatalog = false;
      syncModelChoices(state.root, "memory-choice", model.value);
    });
    state.root.querySelectorAll('[data-runtime-setup-field="memory-choice"]').forEach((choice) => {
      choice.addEventListener("change", () => {
        if (!choice.checked || !model) return;
        state.profileEdited = true;
        state.modelFromCatalog = true;
        model.value = choice.value;
      });
    });
    state.root.querySelectorAll("[data-memory-action]").forEach((button) => {
      button.addEventListener("click", () => {
        const action = button.dataset.memoryAction;
        if (action === "refresh") void load({ preserveInputs: false });
        else if (action === "discover") void discover();
        else if (action === "enable") void enable();
        else if (action === "save-profile") void saveEmbeddingProfile();
        else if (action === "disable") void disable();
        else if (action === "add-connection") void addConnection();
        else if (action === "review-restart") void onReviewRestart?.();
      });
    });
  }

  function selectedProviderId() {
    return textOf(
      state.root?.querySelector("[data-memory-provider]")?.value,
    ).trim();
  }

  function currentModelValue() {
    return textOf(
      state.root?.querySelector("[data-memory-model]")?.value,
    ).trim();
  }

  function clearFeedback() {
    state.message = "";
    state.error = "";
  }

  function showError(message) {
    state.error = message;
    render();
  }

  function recordResult(name, payload) {
    recordControlEvent({
      type: "control",
      name,
      tone: "done",
      summary: payload.backupPath
        ? `backup: ${payload.backupPath}`
        : "restart required",
    });
  }

  async function refreshUsage() {
    if (state.busy || state.profileDraft || state.removingProfileId) return;
    await load();
  }

  function usageLabels(id) {
    if (state.environmentId !== getEnvironmentId()) return [];
    return profileUsageLabels(state, id);
  }

  return { load, mount, refreshUsage, usageLabels };
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}
