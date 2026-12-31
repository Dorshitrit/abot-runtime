import { renderViewTabs } from "../view-tabs.js";
import { workspaceIcon } from "../workspace-icon.js";
import { basketIcon } from "./icons.js";

function sourceLibrary() {
  return `<section class="basket-library" aria-label="Indexed resources">
    <p class="basket-setup-note" data-basket-setup hidden></p>
    <div class="basket-toolbar" data-basket-library-controls></div>
    <div class="basket-bulk" data-basket-bulk hidden>
      <span data-basket-selection-count></span>
      <button type="button" class="workspace-link" data-basket-bulk-index>Re-index</button>
      <button type="button" class="workspace-link basket-remove" data-basket-bulk-remove>Remove from basket</button>
    </div>
    <table class="basket-table">
      <thead><tr>
        <th class="basket-check-cell"><input type="checkbox" data-basket-select-all aria-label="Select all visible sources"></th>
        <th>Source</th><th>Status</th><th class="basket-time-cell">Last indexed</th>
        <th><span class="sr-only">Actions</span></th>
      </tr></thead>
      <tbody data-basket-rows></tbody>
    </table>
    <p class="basket-empty" data-basket-empty hidden></p>
    <footer class="basket-table-footer"><span data-basket-shown></span><span>Personal · All chats</span></footer>
  </section>`;
}

function indexingSettings() {
  return `<section class="basket-settings" aria-label="Resource indexing settings">
    <div class="basket-setting">
      <div><label for="basket-enabled">Enable resources</label>
        <p class="basket-note" id="basket-enabled-help">Make linked files searchable across your chats.</p></div>
      <input id="basket-enabled" class="workspace-switch" type="checkbox" role="switch" aria-describedby="basket-enabled-help" data-basket-enabled>
    </div>
    <div class="basket-setting">
      <div><label for="basket-profile">Embedding profile</label>
        <p class="basket-note" id="basket-profile-help">Switching profiles can rebuild the search index and send file text to the selected provider. Memory has its own profile setting.</p></div>
      <select id="basket-profile" data-basket-profile aria-describedby="basket-profile-help"></select>
    </div>
    <div class="basket-setting">
      <div><label for="basket-matching">Source matching</label>
        <p class="basket-note" id="basket-match-help">Flexible includes weaker matches. Strict shows only very similar sources. Similarity does not guarantee relevance.</p></div>
      <select id="basket-matching" data-basket-match-mode aria-describedby="basket-match-help">
        <option value="flexible">Flexible · 0.3</option>
        <option value="balanced">Balanced · 0.6</option>
        <option value="strict">Strict · 0.9</option>
      </select>
    </div>
    <div class="basket-setting">
      <div><label for="basket-chat-uploads">Add new chat uploads</label>
        <p class="basket-note" id="basket-chat-uploads-help">Automatically add supported files from future uploads. Earlier uploads stay unchanged. Sources remain linked to the chat files.</p></div>
      <input id="basket-chat-uploads" class="workspace-switch" type="checkbox" role="switch" aria-describedby="basket-chat-uploads-help" data-basket-chat-uploads>
    </div>
    <footer class="basket-settings-actions">
      <p class="basket-note" data-basket-formats></p>
      <button type="button" class="workspace-link" data-basket-settings-reset hidden>Reset changes</button>
      <button type="button" class="workspace-action primary-button" data-basket-settings-save>Save settings</button>
    </footer>
  </section>`;
}

export function renderResourceWorkspace() {
  const actions = `<div class="basket-actions" data-basket-add-sources>
    <span class="basket-note" role="status" data-basket-settings-pending hidden>Unsaved changes</span>
    <button type="button" class="workspace-link" data-basket-refresh aria-label="Refresh sources" title="Refresh sources">${workspaceIcon("refresh")}</button>
    <button type="button" class="workspace-action primary-button" data-basket-choose>${basketIcon("folder")}Choose files</button>
  </div>`;
  const tabs = renderViewTabs({
    id: "resources",
    label: "Resource views",
    items: [
      { id: "sources", label: "Sources", content: sourceLibrary() },
      { id: "settings", label: "Settings", content: indexingSettings() },
    ],
    actions,
  });
  return `<div class="workspace-sheet basket-workspace">
    <p class="basket-feedback" role="alert" data-basket-error hidden></p>
    <p class="basket-feedback" role="status" aria-live="polite" data-basket-message hidden></p>
    ${tabs}
  </div>`;
}
