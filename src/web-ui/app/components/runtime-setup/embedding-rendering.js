import { canDiscoverEmbeddingModels, manualEmbeddingModelHint } from "../../lib/embedding-model-discovery.js";
import { renderModelChoices } from "./model-choices.js";
import { renderProviderIcon } from "../model-provider-icon.js";
import {
  embeddingProviderOptions,
  embeddingProviderHasAddress,
  embeddingProviderAcceptsCredential,
} from "./embedding-provider-options.js";
import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";

function field(
  field,
  label,
  value = "",
  type = "text",
  help = "",
  placeholder = "",
) {
  return `<label class="runtime-setup-field"><span>${label}</span><input data-runtime-setup-field="${field}" type="${type}" value="${escapeAttribute(value)}" placeholder="${escapeAttribute(placeholder)}" autocomplete="${type === "password" ? "new-password" : "off"}" spellcheck="false" />${help ? `<small>${help}</small>` : ""}</label>`;
}

function renderEmbeddingCredential(provider, providerType) {
  const credentialConfigured = provider?.credentialConfigured === true;
  let help =
    "Saved privately on the ABot server. Leave blank to keep a configured key.";
  if (providerType === "llamacpp" && !provider)
    help =
      "Optional for a server without authentication. Saved privately on the ABot server.";
  if (credentialConfigured)
    help = "API key already saved. Leave blank to use it.";
  return field(
    "embedding-key",
    providerType === "llamacpp" && !provider
      ? "API key (optional)"
      : "API key (optional if already saved)",
    "",
    "password",
    help,
    credentialConfigured ? "••••••••" : "",
  );
}

function managedEmbeddingMessage(state) {
  const server = state.managedServer;
  if (state.managedCheck?.failed || !server) return "Couldn’t check the server. Try again.";
  if (server.supported === false) return "Managed embeddings are unavailable on this computer.";
  if (server.phase === "error") return "The llama.cpp server needs attention. You can choose another connection.";
  if (server.busy) return "The llama.cpp server is busy. Check again shortly.";
  const model = server.settings?.embedding;
  if (!model) return "No embedding model configured. You can add one in Home under llama.cpp after setup.";
  if (server.phase !== "ready") return "Start the llama.cpp server to use this model, or choose another connection.";
  if (state.managedLlamaEmbedding) return "Model selected. Choose Test and save to confirm.";
  return model.alias ? `${model.alias} is ready.` : "The embedding model is ready.";
}

function managedEmbeddingControls(state) {
  const checking = state.managedCheck?.pending;
  const checked = state.managedCheck?.time;
  const timeLabel = state.managedCheck?.failed ? "Last attempt" : "Checked";
  const canUse = state.managedServer?.settings?.embedding && state.managedServer.phase === "ready";
  const showUse = canUse && !state.managedCheck?.failed && !state.managedLlamaEmbedding;
  return `<div class="runtime-managed-embedding-copy">
      <strong>ABot-managed embeddings</strong>
      <div role="status" aria-atomic="true">
        <p class="runtime-setup-feedback">${escapeHtml(managedEmbeddingMessage(state))}${checked ? ` <span>${timeLabel} ${escapeHtml(checked)}</span>` : ""}</p>
      </div>
    </div>
    <div class="runtime-managed-embedding-actions">
      <button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="embedding-refresh-managed" aria-label="Check ABot-managed embeddings" ${state.busy ? "disabled" : ""}>${checking ? "Checking…" : "Check"}</button>
      ${showUse ? `<button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="embedding-managed" aria-label="Use model for ABot-managed embeddings" ${state.busy ? "disabled" : ""}>Use model</button>` : ""}
    </div>`;
}

// Keep the form and its scroll position intact for a status-only refresh.
export function syncManagedEmbeddingCheck(row, state) {
  const panel = row.closest(".runtime-setup-panel");
  panel.setAttribute("aria-busy", String(state.busy));
  panel.querySelector("[data-wizard-content]").inert = state.busy;
  panel.querySelector("[data-wizard-footer]").inert = state.busy;
  row.innerHTML = managedEmbeddingControls(state);
}

function embeddingProviderField(state, providerType) {
  const providers = embeddingProviderOptions(state.providers);
  const options = providers.map(({ id, label }) => {
    const selected = state.provider === id;
    const managed = selected && state.managedLlamaEmbedding;
    const name = managed ? "llama.cpp · managed by ABot" : label;
    return `<option value="${escapeAttribute(id)}" ${selected ? "selected" : ""}>${escapeHtml(name)}</option>`;
  });
  return `<label class="runtime-setup-field">
    <span class="runtime-embedding-provider">${providerType ? renderProviderIcon(providerType) : ""}Embedding provider</span>
    <select data-runtime-setup-field="embedding-provider">
      <option value="" disabled ${!state.provider ? "selected" : ""}>Choose an embedding provider</option>
      ${options.join("")}
    </select>
  </label>`;
}

function discoveryControls(state, providerType, configuredProvider, models) {
  if (!configuredProvider) return "";
  const picker = renderModelChoices({
    models, selected: state.model, field: "embedding-choice",
    label: "Models for memory", disabled: state.busy,
  });
  if (providerType === "llamacpp") {
    if (!models.length) return "";
    return `<p class="runtime-setup-feedback">IDs reported by your llama.cpp server. Test a model to verify embedding support.</p>${picker}`;
  }
  if (!canDiscoverEmbeddingModels(providerType)) return "";
  return `<div class="embedding-discovery">
    <button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="embedding-discover">
      <svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>
      <span>Discover models</span>
    </button>
    <p class="runtime-setup-feedback" role="status">${escapeHtml(state.message || "List models from the saved connection.")}</p>
  </div>${picker}`;
}

function embeddingTarget(state, providerType, configuredProvider, models) {
  if (!state.provider) return '<p class="runtime-setup-feedback">Choose a separate connection for embeddings. OpenAI requires an API key. Local servers may work without one.</p>';
  const hasAddress = embeddingProviderHasAddress(providerType) && !configuredProvider;
  const needsCredential = !state.managedLlamaEmbedding && embeddingProviderAcceptsCredential(providerType, configuredProvider);
  return `
    ${providerType === "llamacpp" && !configuredProvider ? field("embedding-connection-id", "Connection ID", state.newProviderId, "text", "A separate connection keeps your chat server settings unchanged.") : ""}
    ${hasAddress ? field("embedding-url", providerType === "llamacpp" ? "llama.cpp address" : "Ollama address", state.baseUrl, "url", "Use the address reachable from the computer running ABot.") : ""}
    ${discoveryControls(state, providerType, configuredProvider, models)}
    ${field("embedding-model", "Embedding model ID", state.model, "text", manualEmbeddingModelHint(providerType), models.length ? "Select above or enter a model ID" : "Enter an embedding model ID")}
    ${needsCredential ? renderEmbeddingCredential(configuredProvider, providerType) : ""}
    <p class="runtime-setup-feedback">Testing sends one sample to the selected provider. Once active, Memory sends it text for indexing and search.</p>`;
}

export function renderEmbeddingSetup(state, providerType, configuredProvider, models = state.models) {
  if (!state.loaded)
    return `<p class="runtime-setup-feedback" role="${state.error ? "alert" : "status"}">${escapeHtml(state.error || "Loading embedding options…")}</p>${state.error ? '<button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="embedding-reload">Try again</button>' : ""}`;
  const managed = state.managedAvailable
    ? `<div class="runtime-managed-embedding" data-managed-embedding>${managedEmbeddingControls(state)}</div>`
    : "";
  const hasManagedModel = Boolean(state.managedServer?.settings?.embedding);
  return `<div class="runtime-embedding-fields">
    ${state.status?.enabled ? '<p class="runtime-setup-feedback">Memory is already configured. You can keep it or test and save changes.</p>' : ""}
    ${hasManagedModel ? managed : ""}
    ${embeddingProviderField(state, providerType)}
    ${embeddingTarget(state, providerType, configuredProvider, models)}
    ${state.error ? `<p class="runtime-setup-feedback error" role="alert">${escapeHtml(state.error)}</p>` : ""}
    ${state.busy && !state.managedCheck?.pending ? '<p class="runtime-setup-feedback" role="status">Checking embedding settings…</p>' : ""}
    ${hasManagedModel ? "" : managed}
  </div>`;
}
