import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { mountViewTabs } from "../view-tabs.js";
import { renderResourceWorkspace } from "./layout.js";
import { createBasketSourcePicker } from "./source-picker.js";
import { createBasketSourceDetails } from "./source-details.js";
import { renderBasketSourceRows } from "./resource-rows.js";
import { createBasketLibraryControls } from "./library-controls.js";

function setupHint(view) {
  if (!view?.settings) return "";
  if (!view.settings.enabled) return "Resources are off. Enable them in Settings to search your sources.";
  const id = view.settings.embeddingProfileId;
  if (!id) return "Choose an embedding profile in Settings to index your sources.";
  if (view.embeddingProfiles?.some(profile => profile.id === id)) return "";
  return "The saved embedding profile is unavailable. Choose another in Settings.";
}

function emptyLibraryMessage(snapshot) {
  if (snapshot.loading) return "Loading sources…";
  if (snapshot.sources.length) return "No sources match this view.";
  return "Choose files to link them across your chats. Original files stay in place.";
}

export function createInformationBasketWorkspace({ root, actions, documentRoot = document }) {
  root.innerHTML = renderResourceWorkspace();
  mountViewTabs(root);
  const find = (selector) => root.querySelector(selector);
  const libraryControls = createBasketLibraryControls({ root: find("[data-basket-library-controls]"), actions });
  const picker = createBasketSourcePicker({ root, actions: actions.picker, documentRoot });
  const details = createBasketSourceDetails({ root, close: () => actions.showDetails(""), documentRoot });
  let current;
  let rowsMarkup = "";
  let profilesMarkup = "";
  const selectedIds = () => current?.selected || [];
  root.addEventListener("click", (event) => {
    const button = event.target.closest?.("button");
    if (!button || button.closest(".basket-picker-dialog")) return;
    if (button.hasAttribute("data-basket-choose")) void actions.picker.open();
    if (button.hasAttribute("data-basket-refresh")) void actions.refresh();
    if (button.hasAttribute("data-basket-settings-save")) void actions.saveSettings();
    if (button.hasAttribute("data-basket-settings-reset")) actions.resetSettings();
    if (button.hasAttribute("data-basket-detail")) actions.showDetails(button.dataset.basketDetail);
    if (button.hasAttribute("data-basket-reindex")) void actions.reindex([button.dataset.basketReindex]);
    if (button.hasAttribute("data-basket-remove")) void actions.remove([button.dataset.basketRemove]);
    if (button.hasAttribute("data-basket-bulk-index")) void actions.reindex(selectedIds());
    if (button.hasAttribute("data-basket-bulk-remove")) void actions.remove(selectedIds());
  });
  find("[data-basket-enabled]").addEventListener("change", (event) => actions.changeSettings("enabled", event.target.checked));
  find("[data-basket-chat-uploads]").addEventListener("change", (event) => actions.changeSettings("indexChatUploads", event.target.checked));
  find("[data-basket-profile]").addEventListener("change", (event) => actions.changeSettings("embeddingProfileId", event.target.value || null));
  find("[data-basket-match-mode]").addEventListener("change", (event) => actions.changeSettings("matchMode", event.target.value));
  root.addEventListener("change", (event) => {
    if (event.target.hasAttribute?.("data-basket-select-all")) actions.selectVisible(event.target.checked);
    if (event.target.hasAttribute?.("data-basket-select")) actions.select(event.target.dataset.basketSelect, event.target.checked);
  });
  function renderSettings(snapshot) {
    const { settingsDraft: settings, view } = snapshot;
    const profiles = view?.embeddingProfiles || [];
    const currentId = settings?.embeddingProfileId || "";
    const currentMissing = currentId && !profiles.some((profile) => profile.id === currentId);
    const nextProfiles = `<option value="">${profiles.length ? "Select an embedding profile" : "No saved embedding profiles"}</option>` +
      (currentMissing ? `<option value="${escapeAttribute(currentId)}">Unavailable profile: ${escapeHtml(currentId)}</option>` : "") +
      profiles.map((profile) => `<option value="${escapeAttribute(profile.id)}">${escapeHtml(profile.label)} · ${escapeHtml(profile.model)}${profile.provider ? " · " + escapeHtml(profile.provider) : ""}</option>`).join("");
    if (profilesMarkup !== nextProfiles) { find("[data-basket-profile]").innerHTML = nextProfiles; profilesMarkup = nextProfiles; }
    find("[data-basket-profile]").value = currentId;
    find("[data-basket-profile]").disabled = !view || Boolean(snapshot.mutation);
    find("[data-basket-match-mode]").value = settings?.matchMode || "balanced";
    find("[data-basket-match-mode]").disabled = !view || Boolean(snapshot.mutation);
    find("[data-basket-chat-uploads]").checked = settings?.indexChatUploads === true;
    find("[data-basket-chat-uploads]").disabled = !view || Boolean(snapshot.mutation);
    find("[data-basket-enabled]").checked = settings?.enabled === true;
    find("[data-basket-enabled]").disabled = !view || Boolean(snapshot.mutation);
    find("[data-basket-settings-save]").disabled = !snapshot.settingsDirty || Boolean(snapshot.mutation);
    find("[data-basket-settings-reset]").hidden = !snapshot.settingsDirty;
    find("[data-basket-settings-pending]").hidden = !snapshot.settingsDirty;
    find("[data-basket-settings-reset]").disabled = Boolean(snapshot.mutation);
    const formats = (view?.supportedExtensions || []).join(", ");
    find("[data-basket-formats]").textContent = formats ? `Supported files: ${formats}` : "Loading supported formats…";
  }
  function render(snapshot) {
    current = snapshot;
    renderSettings(snapshot);
    libraryControls.render(snapshot);
    const nextRows = renderBasketSourceRows(snapshot);
    if (nextRows !== rowsMarkup) { find("[data-basket-rows]").innerHTML = nextRows; rowsMarkup = nextRows; }
    for (const checkbox of root.querySelectorAll("[data-basket-select]")) checkbox.checked = snapshot.selected.includes(checkbox.dataset.basketSelect);
    const selectedVisible = snapshot.visibleSources.filter((source) => snapshot.selected.includes(source.sourceId)).length;
    const selectAll = find("[data-basket-select-all]");
    selectAll.checked = snapshot.visibleSources.length > 0 && selectedVisible === snapshot.visibleSources.length;
    selectAll.indeterminate = selectedVisible > 0 && selectedVisible < snapshot.visibleSources.length;
    selectAll.disabled = Boolean(snapshot.mutation) || !snapshot.visibleSources.length;
    find("[data-basket-rows]").setAttribute("aria-busy", String(snapshot.loading));
    const setup = find("[data-basket-setup]");
    setup.textContent = setupHint(snapshot.view);
    setup.hidden = !setup.textContent;
    find("[data-basket-shown]").textContent = `${snapshot.visibleSources.length} of ${snapshot.sources.length} sources`;
    find("[data-basket-bulk]").hidden = !snapshot.selected.length;
    find("[data-basket-selection-count]").textContent = `${snapshot.selected.length} selected`;
    find("[data-basket-bulk-index]").disabled = Boolean(snapshot.mutation);
    find("[data-basket-bulk-remove]").disabled = Boolean(snapshot.mutation);
    find("[data-basket-choose]").disabled = !snapshot.view || Boolean(snapshot.mutation);
    find("[data-basket-refresh]").disabled = snapshot.loading || Boolean(snapshot.mutation);
    find("[data-basket-empty]").hidden = Boolean(snapshot.visibleSources.length);
    find("[data-basket-empty]").textContent = emptyLibraryMessage(snapshot);
    for (const [selector, value] of [["[data-basket-error]", snapshot.error], ["[data-basket-message]", snapshot.message]]) {
      find(selector).textContent = value; find(selector).hidden = !value;
    }
    details.render(snapshot.detail);
    picker.render(snapshot.picker, snapshot.mutation);
  }
  return { render };
}
