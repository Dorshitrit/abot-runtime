import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { configuredProviderConnections, providerEditFields } from "./provider-connections.js";
import { renderProviderIcon } from "../model-provider-icon.js";
import { renderViewTabs } from "../view-tabs.js";

const actionPaths = {
  "chatgpt-accounts": "M16 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM4 21v-2a5 5 0 0 1 5-5h6a5 5 0 0 1 5 5v2",
  "edit-provider": "M12 20h9M16.5 3.5a2.12 2.12 0 0 1 3 3L8 18l-4 1 1-4Z",
  "delete-provider": "M4 7h16M9 7V4h6v3M7 7l1 13h8l1-13M10 11v5M14 11v5",
};

function renderConnectionAction(action, label, target) {
  const attribute = action === "chatgpt-accounts" ? "data-account-ref" : "data-provider-id";
  const title = escapeAttribute(label);
  return `<button type="button" class="icon-button" data-config-action="${action}" ${attribute}="${escapeAttribute(target)}"
    aria-label="${title}" title="${title}">
    <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor"
      stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${actionPaths[action]}"></path></svg>
  </button>`;
}

function renderConnection(connection) {
  const { id, type, modelIds, embeddingIds, settings } = connection;
  const usage = [`${modelIds.length} ${modelIds.length === 1 ? "model" : "models"}`];
  if (embeddingIds.length) usage.push(`${embeddingIds.length} embedding ${embeddingIds.length === 1 ? "profile" : "profiles"}`);
  const summary = usage.join(" · ");
  const distinctType = type && type.toLowerCase() !== id.toLowerCase();
  return `<article class="config-provider-card config-connection-row">
    ${renderProviderIcon(type)}
    <div class="config-provider-identity" title="${escapeAttribute(summary)}">
      <h3>${escapeHtml(id)}</h3>${distinctType ? `<span>${escapeHtml(type)}</span>` : ""}
      <span class="sr-only">${escapeHtml(summary)}</span>
    </div>
    <footer>
      ${type === "openai-chatgpt" ? renderConnectionAction("chatgpt-accounts", `Manage ChatGPT account for ${id}`, settings.accountRef) : ""}
      ${providerEditFields(type).length ? renderConnectionAction("edit-provider", `Edit ${id} connection`, id) : ""}
      ${renderConnectionAction("delete-provider", `Delete ${id} connection`, id)}
    </footer>
  </article>`;
}

function renderEmbedding(id, connection, profile) {
  return `<article class="config-provider-card">
    ${renderProviderIcon(connection.type)}
    <div class="config-provider-identity">
      <h3>${escapeHtml(profile.label || id)}</h3>
      <span>${escapeHtml(profile.model)}</span>
    </div>
    <div class="config-provider-usage">${escapeHtml(connection.id)}</div>
    <small class="embedding-profile-badge" data-embedding-usage="${escapeAttribute(id)}" hidden></small>
  </article>`;
}

export function syncEmbeddingUsage(root, labelsFor) {
  if (!labelsFor) return;
  for (const badge of root.querySelectorAll("[data-embedding-usage]")) {
    const labels = labelsFor(badge.dataset.embeddingUsage);
    badge.textContent = labels.join(" · ");
    badge.hidden = !labels.length;
  }
}

export function renderModelSetupEntry(runtime, models, content = "") {
  const connections = configuredProviderConnections(runtime, models);
  const embeddings = connections.flatMap((connection) =>
    connection.embeddingIds.map((id) => renderEmbedding(id, connection, runtime.config.models.embeddingProfiles[id])));
  const actions = `<div class="model-library-actions">
    <button type="button" data-config-action="chatgpt-accounts" aria-label="ChatGPT accounts" title="ChatGPT accounts">
      ${renderProviderIcon("openai-chatgpt")}<span>ChatGPT accounts</span>
    </button>
    <button type="button" data-config-action="add-provider">Add provider</button>
    <span class="model-action-divider" aria-hidden="true"></span>
    <button type="button" class="primary-button" data-config-action="add-model">Add model</button>
  </div>`;
  return `<div class="config-model-setup-entry">
    ${renderViewTabs({
      id: "model-library",
      label: "Models and providers",
      actions,
      items: [
        { id: "profiles", label: "Models", count: models.length, content },
        { id: "connections", label: "Connections", count: connections.length,
          content: connections.map(renderConnection).join("") ||
            '<p class="muted">Use Add model to connect your first provider.</p>' },
        { id: "embeddings", label: "Embeddings", count: embeddings.length,
          content: `<button type="button" class="workspace-link" data-config-action="memory-setup">Manage embedding profiles in Memory</button>${embeddings.join("") ||
            '<p class="muted">No embedding profiles configured.</p>'}` },
      ],
    })}
  </div>`;
}
