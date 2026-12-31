import { workspaceIcon } from "../workspace-icon.js";
import { escapeHtml, escapeAttribute, formatTime } from "../../lib/text-format.js";
import { workspaceRouteUrl } from "../../lib/workspace-route.js";
import { notificationErrorBadge, notificationIssueDetails, notificationIssueAction } from "./error-presentation.js";

export const NOTIFICATION_KIND_LABELS = Object.freeze({
  reply: "Assistant replies",
  failure: "Failures",
  approval: "Approval requests",
  proposal: "SPARK suggestions",
  automation: "Automation runs",
});

const DELIVERY_LABELS = Object.freeze({
  pending: "Waiting to send",
  submitted: "Sent to computer",
  disabled: "Desktop alerts off",
  unavailable: "Computer unavailable",
  failed: "Desktop alert failed",
  unknown: "Delivery not confirmed",
});

const NOTIFICATION_KIND_ICONS = Object.freeze({
  reply: '<path d="M5 4h14v11H9l-4 4V4Z" /><path d="M9 8h6M9 11h4" />',
  failure: '<path d="m12 3 10 18H2L12 3Z" /><path d="M12 9v5M12 17h.01" />',
  approval: '<path d="M12 3 4 6v6c0 5 8 9 8 9s8-4 8-9V6l-8-3Z" /><path d="m8 12 3 3 5-6" />',
  proposal: '<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z" />',
  automation: '<rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 8h10M8 12l3 2 4-4" />',
});

function renderNotificationTimestamp(createdAt) {
  const date = new Date(createdAt);
  const full = escapeAttribute(formatTime(createdAt));
  const short = date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
  return `<time datetime="${escapeAttribute(date.toISOString())}" title="${full}" aria-label="${full}">${escapeHtml(short)}</time>`;
}

function notificationBodyRepeatsTitle(item) {
  return item.body.trim() === item.title.trim();
}

function hasBoundAutomationSource(item, url) {
  if (!item.sourceUrl.startsWith("/automations?")) return false;
  if (url.pathname !== "/automations" || url.hash) return false;
  if (typeof item.automationId !== "string" || !item.automationId) return false;
  if (typeof item.runId !== "string" || !item.runId) return false;
  if (item.sessionId !== undefined || item.requestId !== undefined) return false;
  const expected = {
    environment: item.environmentId,
    automation: item.automationId,
    run: item.runId,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (url.searchParams.getAll(key).length !== 1) return false;
    if (url.searchParams.get(key) !== value) return false;
  }
  return [...url.searchParams.keys()].every((key) => Object.hasOwn(expected, key));
}

export function notificationSourceUrl(item) {
  if (typeof item?.sourceUrl !== "string") return "";
  if (!item.sourceUrl.startsWith("/")) return "";
  let url;
  try {
    url = new URL(item.sourceUrl, "https://abot.invalid");
  } catch {
    return "";
  }
  if (url.origin !== "https://abot.invalid") return "";
  if (item.agentSource) {
    // Validate the stored notification's original source before linking to Home.
    const environment = item.environmentId;
    const agent = item.agentSource.agentId;
    if (!environment || !agent) return "";
    if (item.sourceUrl !== `/agents?${new URLSearchParams({ environment, agent })}`) return "";
    return workspaceRouteUrl({ workspace: "home", environment, agent });
  }
  if (url.searchParams.has("agent")) return "";
  if (item.kind === "automation")
    return hasBoundAutomationSource(item, url) ? `${url.pathname}${url.search}` : "";
  if (!["/chat", "/learning", "/home", "/notifications"].includes(url.pathname)) return "";
  if (url.searchParams.get("environment") !== item.environmentId) return "";
  return `${url.pathname}${url.search}${url.hash}`;
}

function renderNotificationDeliveryError(delivery) {
  if (!["failed", "unknown", "unavailable"].includes(delivery?.status)) return "";
  if (typeof delivery.error !== "string") return "";
  const error = delivery.error.trim();
  if (!error) return "";
  const message = error.includes("#< CLIXML")
    ? "The computer returned an unreadable error."
    : error;
  return `<p class="notification-delivery-error" dir="auto">${escapeHtml(message)}</p>`;
}

export function renderNotificationItem(item, busy) {
  const read = item.readAt != null;
  const source = notificationSourceUrl(item);
  const label = NOTIFICATION_KIND_LABELS[item.kind] || "Notification";
  const delivery = item.channel === "in-app" ? "In-app only"
    : DELIVERY_LABELS[item.delivery?.status] || "Delivery not confirmed";
  const attributes = `data-notification-id="${escapeAttribute(item.id)}"`;
  const readAction = read ? "Mark unread" : "Mark read";
  const icon = NOTIFICATION_KIND_ICONS[item.kind] || NOTIFICATION_KIND_ICONS.reply;
  const preview = notificationBodyRepeatsTitle(item) ? ""
    : `<span class="notification-item-preview" dir="auto">${escapeHtml(item.body)}</span>`;
  const readIcon = read ? "envelope" : "read";
  return `<li class="notification-item ${read ? "" : "is-unread"} ${item.severity === "error" ? "is-error" : ""}" ${attributes}>
    <details class="notification-item-details" ${attributes}>
      <summary data-notification-detail="${escapeAttribute(item.id)}">
        <span class="notification-kind-icon" role="img" aria-label="${escapeAttribute(label)}" title="${escapeAttribute(label)}">
          <svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>
        </span>
        ${read ? "" : '<span class="notification-read-state" aria-label="Unread" role="img"></span>'}
        <span class="notification-item-copy">
          <span class="notification-item-heading">
            <span class="notification-item-title" role="heading" aria-level="3" dir="auto">${escapeHtml(item.title)}</span>
            ${notificationErrorBadge(item)}
            ${workspaceIcon("down")}
          </span>
          ${preview}
        </span>
      </summary>
      <div class="notification-item-expanded">
        <p dir="auto">${escapeHtml(item.body)}</p>
        <div class="notification-item-meta"><span>${escapeHtml(label)}</span><span>${escapeHtml(delivery)}</span></div>
        ${notificationIssueDetails(item)}
        ${renderNotificationDeliveryError(item.delivery)}
      </div>
    </details>
    <div class="notification-item-footer">
      ${renderNotificationTimestamp(item.createdAt)}
      <div class="notification-item-actions">
        ${notificationIssueAction(item, busy)}
        <button class="workspace-link" type="button" data-notification-action="read" ${attributes} aria-label="${readAction}" title="${readAction}" ${busy ? "disabled" : ""}>${workspaceIcon(readIcon)}</button>
        ${source ? `<a class="workspace-link" href="${escapeAttribute(source)}" data-notification-action="open" ${attributes} title="Open source" aria-label="Open source">${workspaceIcon("open")}</a>` : ""}
      </div>
    </div>
  </li>`;
}

function notificationSetting(kind, label, preferences, disabled) {
  return `<label class="notification-setting">
    <svg viewBox="0 0 24 24" aria-hidden="true">${NOTIFICATION_KIND_ICONS[kind]}</svg>
    <span>${label}</span>
    <input class="workspace-switch" type="checkbox" role="switch" data-notification-kind="${kind}" ${preferences.kinds?.[kind] ? "checked" : ""} ${disabled}>
  </label>`;
}

export function renderNotificationSettings(snapshot) {
  const preferences = snapshot.preferences;
  const feedback = snapshot.error
    ? `<p class="notification-feedback is-error" role="alert">${escapeHtml(snapshot.error)}</p>`
    : "";
  if (!preferences && feedback) return feedback;
  if (!preferences) {
    const message = snapshot.loading ? "Loading notification settings…" : "Notification settings are unavailable.";
    return `<p class="notification-feedback" role="status">${message}</p>`;
  }
  const disabled = snapshot.busy ? "disabled" : "";
  const desktop = snapshot.desktop || {};
  const status = desktop.available
    ? "Computer access is connected. Alerts can arrive while your browser is closed."
    : "Connect Computer access to receive desktop alerts.";
  const settings = Object.entries(NOTIFICATION_KIND_LABELS)
    .map(([kind, label]) => notificationSetting(kind, label, preferences, disabled));
  return `<div class="notification-settings-body">
      ${feedback}
      <label class="notification-setting notification-desktop">
        <span>Desktop notifications</span>
        <input class="workspace-switch" type="checkbox" role="switch" aria-describedby="notification-computer-status" data-notification-preference="desktopEnabled" ${preferences.desktopEnabled ? "checked" : ""} ${disabled}>
      </label>
      <p class="notification-computer-status" id="notification-computer-status" role="status">${escapeHtml(desktop.message || status)}</p>
      <div class="notification-kind-settings" role="group" aria-labelledby="notification-kind-title">
        <h3 id="notification-kind-title">Notify me about</h3>
        ${settings.join("")}
      </div>
      <p class="notification-settings-note">History is always saved. Replies in the active conversation stay silent. System notification settings apply.</p>
    </div>`;
}
