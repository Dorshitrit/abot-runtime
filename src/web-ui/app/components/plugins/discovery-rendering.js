import {
  isPluginPlatformUnavailable,
  renderPluginPlatformNotice,
} from "./compatibility.js";
import { renderPluginConfigurationFields } from "./configuration-fields.js";
import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";

function renderPluginReview(review, busy) {
  if (!review) return "";
  const installLabel = isPluginPlatformUnavailable(review.compatibility)
    ? "Install"
    : "Install and enable";
  const installButton = `<button type="button" class="primary-button" data-plugin-install-confirm ${busy ? "disabled" : ""}>${busy ? "Installing…" : installLabel}</button>`;
  return `<section class="plugin-install-review" aria-label="Plugin installation review">
    <header class="plugin-install-heading"><div><h3>${escapeHtml(review.id)} ${review.version ? `<small>v${escapeHtml(review.version)}</small>` : ""}</h3><p>Not installed yet.</p></div>${installButton}</header>
    <p>${escapeHtml(review.description)}</p>
    ${renderPluginPlatformNotice(review.compatibility)}
    <dl><dt>Source</dt><dd>${escapeHtml(review.source.repository)}</dd><dt>Commit</dt><dd><code>${escapeHtml(review.source.ref)}</code></dd></dl>
    <ul class="plugin-install-capabilities">${review.capabilities.map((capability) => `<li><strong>${escapeHtml(capability.id)}</strong><p>${escapeHtml(capability.description)}</p><span>${capability.operations.map((operation) => escapeHtml(`${operation.name} · approval ${operation.approval}`)).join(" / ")}</span></li>`).join("")}</ul>
    ${renderPluginConfigurationFields(review.configuration, busy)}
    <p class="plugin-install-trust">This plugin contains code that runs with the Runtime's access. Install it only if you trust its publisher. Installation does not run a build or setup script.</p>
    ${installButton}
    <button type="button" data-plugin-review-cancel ${busy ? "disabled" : ""}>Cancel review</button>
  </section>`;
}

export function renderPluginDiscovery(state) {
  const { repository, ref, path } = state.source;
  const showSourceOptions = Boolean(ref || path);
  const disabled = state.busy ? "disabled" : "";
  return `<section class="plugin-discovery" aria-label="Discover plugins" aria-busy="${state.busy}">
    <section class="plugin-marketplace-card">
      <div>
        <h2>ABot Marketplace</h2>
        <p>Find plugins shared by the community.</p>
      </div>
      <a href="https://abot-ai.com/marketplace/" target="_blank" rel="noopener noreferrer">Browse Marketplace <span aria-hidden="true">↗</span></a>
    </section>
    <section class="plugin-source-card">
      <h2>Install from GitHub</h2>
      <p>Review a public plugin before installing it.</p>
      <form data-plugin-source-form>
        <label><span>Repository URL</span>
          <input name="repository" type="url" autocomplete="off" placeholder="https://github.com/owner/plugin" value="${escapeAttribute(repository)}" required ${disabled}>
        </label>
        <details${showSourceOptions ? " open" : ""}>
          <summary>Revision and plugin folder</summary>
          <div class="plugin-source-options">
            <label><span>Revision <small>(optional)</small></span>
              <input name="ref" autocomplete="off" placeholder="Branch, tag or commit" value="${escapeAttribute(ref || "")}" ${disabled}>
            </label>
            <label><span>Plugin folder <small>(optional)</small></span>
              <input name="path" autocomplete="off" placeholder="Repository root" value="${escapeAttribute(path || "")}" ${disabled}>
            </label>
          </div>
        </details>
        <button type="submit" class="primary-button" ${disabled}>${state.busy ? "Working…" : "Review plugin"}</button>
      </form>
      <p data-plugin-install-status class="${state.error ? "error-text" : ""}" role="${state.error ? "alert" : "status"}" aria-live="polite">${escapeHtml(state.error || state.message)}</p>
      ${renderPluginReview(state.review, state.busy)}
    </section>
  </section>`;
}
