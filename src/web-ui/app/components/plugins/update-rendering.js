import {
  escapeAttribute,
  escapeHtml,
  formatTime,
} from "../../lib/text-format.js";

function checkMessage(updates) {
  if (updates.checking) return "Checking the Marketplace…";
  if (updates.error) return updates.error;
  if (!updates.checkedAt)
    return "Only Marketplace releases are checked automatically.";
  return "Marketplace checked " + formatTime(updates.checkedAt);
}

export function renderUpdateCheck(updates, busy) {
  if (!updates?.enabled) return "";
  return `<div class="plugin-update-bar">
    <span role="${updates.error ? "alert" : "status"}" class="${updates.error ? "error-text" : ""}">${escapeHtml(checkMessage(updates))}</span>
    <button type="button" data-plugin-check-updates ${busy || updates.checking ? "disabled" : ""}>Check for updates</button>
  </div>`;
}

function updateStatus(update) {
  if (!update) return "GitHub installation";
  if (update.status === "current") return "Up to date";
  if (update.status === "unlisted") return "No Marketplace match";
  const version = update.version || update.ref.slice(0, 8);
  if (update.status === "different") return "Marketplace revision · " + version;
  return "Update available · " + version;
}

export function renderPluginUpdateAction(plugin, updates, busy) {
  if (!updates?.enabled || !plugin.removable) return "";
  const update = updates.entries.get(plugin.id);
  const label =
    update?.status === "available" ? "Review update" : "Review revision";
  return `<div class="plugin-update-bar">
    <span data-update-status="${escapeAttribute(update?.status)}">${escapeHtml(updateStatus(update))}</span>
    <button type="button" data-plugin-review-update="${escapeAttribute(plugin.id)}" aria-label="${escapeAttribute(label + " for " + plugin.id)}" ${busy ? "disabled" : ""}>${label}</button>
  </div>`;
}

export function renderUpdateDialog(pluginId, ref) {
  return `<h2 tabindex="-1" autofocus>Update ${escapeHtml(pluginId)}</h2>
    <form data-plugin-revision>
      <label for="plugin-update-ref">GitHub branch, tag or commit in the original repository</label>
      <div class="plugin-update-bar">
        <input id="plugin-update-ref" name="ref" value="${escapeAttribute(ref)}" maxlength="200" required autocomplete="off" autocapitalize="none" spellcheck="false">
        <button type="submit">Review</button>
      </div>
    </form>
    <div data-plugin-update-details></div>
    <p data-plugin-update-status role="status" aria-live="polite"></p>
    <div class="plugin-configuration-actions">
      <button type="button" data-plugin-update-close>Cancel</button>
      <button type="button" class="primary-button" data-plugin-update-confirm disabled>Update</button>
    </div>`;
}

function changesList(entries) {
  return (
    "<ul>" +
    entries.map((entry) => "<li>" + escapeHtml(entry) + "</li>").join("") +
    "</ul>"
  );
}

export function renderUpdateReview(review) {
  const { source, installedVersion, installedRef, version, changes, blockers } =
    review;
  const folder = source.path ? " / " + source.path : "";
  return `<p class="plugin-update-source">${escapeHtml(source.repository + folder)}</p>
    <dl>
      <dt>Installed · ${escapeHtml(installedVersion || "Version unspecified")}</dt>
      <dd><code>${escapeHtml(installedRef)}</code></dd>
      <dt>Proposed · ${escapeHtml(version || "Version unspecified")}</dt>
      <dd><code>${escapeHtml(source.ref)}</code></dd>
    </dl>
    ${changes.length ? "<h3>Changes</h3>" + changesList(changes) : "<p>Tool permissions and configuration declarations are unchanged.</p>"}
    ${
      blockers.length
        ? '<div class="error-text"><h3>Resolve before updating</h3>' +
          changesList(blockers) +
          "</div>"
        : "<p>Update approves the listed changes and applies the saved configuration across environments. Only install code you trust.</p>"
    }`;
}
