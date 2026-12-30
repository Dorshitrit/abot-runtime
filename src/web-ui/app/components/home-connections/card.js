import { escapeHtml } from "../../lib/text-format.js";
import { updateLiveRegion } from "../../lib/live-region.js";
import { dashboardIcon } from "../dashboard/icons.js";

const statusIcons = { success: "success", attention: "failed", failed: "failed", active: "active", neutral: "unknown" };

export function createConnectionCard({ documentRoot, id, label, icon, opensDialog = true, defaultAction = "Manage" }) {
  const button = documentRoot.createElement("button");
  button.type = "button";
  button.className = "home-connection-card";
  button.setAttribute("data-home-connection", id);
  if (opensDialog) button.setAttribute("aria-haspopup", "dialog");
  button.innerHTML = `<span class="home-connection-heading">
      ${dashboardIcon(icon)}<span>${escapeHtml(label)}</span>${dashboardIcon("arrow")}
    </span>
    <span class="home-connection-footer">
      <span class="home-connection-status" data-connection-status role="status" aria-live="polite" aria-atomic="true"></span>
      <span data-connection-hint></span>
      <span class="home-connection-detail" data-connection-detail></span>
    </span>`;
  const detailNode = button.querySelector("[data-connection-detail]");
  const statusNode = button.querySelector("[data-connection-status]");
  const hintNode = button.querySelector("[data-connection-hint]");
  function render({ detail = "", hint = "", status = "Checking", tone = "neutral", actionLabel = defaultAction, disabled = false } = {}) {
    const statusTone = Object.hasOwn(statusIcons, tone) ? tone : "neutral";
    detailNode.textContent = detail;
    statusNode.dataset.tone = statusTone;
    const markup = `${dashboardIcon(statusIcons[statusTone])}<span>${escapeHtml(status)}</span>`;
    updateLiveRegion(statusNode, markup);
    hintNode.textContent = hint;
    hintNode.hidden = !hint;
    const needsDetail = disabled || statusTone === "attention" || statusTone === "failed";
    detailNode.hidden = !detail || (!needsDetail && (statusTone === "success" || Boolean(hint)));
    button.disabled = disabled;
    const description = [label, status, hint, detail, actionLabel].filter(Boolean).join(". ");
    button.setAttribute("aria-label", description);
    button.setAttribute("title", description);
  }
  render();
  return { button, render };
}
