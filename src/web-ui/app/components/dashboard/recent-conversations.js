import { escapeHtml } from "../../lib/text-format.js";
import {
  dashboardTimePresentation,
  projectDashboardConversations,
} from "../../lib/dashboard-presentation.js";
import { dashboardIcon } from "./icons.js";

export function conversationRow(session, trail = "") {
  const time = dashboardTimePresentation(session.updatedAt);
  const metadata = [];
  if (session.readStateUnavailable) metadata.push("Unread status unavailable");
  if (session.unreadCount > 0)
    metadata.push(
      `${session.unreadCount} unread ${session.unreadCount === 1 ? "message" : "messages"}`,
    );
  if (time && !trail) metadata.push(time.label);
  if (!time && !metadata.length) metadata.push("No messages yet");
  const detail = metadata.length
    ? `<span class="home-row-detail" title="${escapeHtml(time?.title || "")}">${escapeHtml(metadata.join(" · "))}</span>` : "";
  const timestamp = time && trail
    ? `<time class="home-row-time" datetime="${time.dateTime}" title="${escapeHtml(time.title)}">${escapeHtml(time.label)}</time>` : "";
  // A scheduled run can link to this same session. Keep the focus keys distinct.
  return `<button type="button" class="home-recent-row${session.unreadCount > 0 ? " has-unread" : ""}" data-run-id="" data-dashboard-action="conversation" data-session-id="${escapeHtml(session.id)}">
    <span class="home-event-icon">${dashboardIcon("conversations")}</span>
    <span class="home-row-copy"><span class="home-row-title" dir="auto">${escapeHtml(session.title)}</span>${detail}</span>
    ${timestamp}${trail}
  </button>`;
}

function conversationsState({ loading, error }) {
  if (loading)
    return '<p class="home-panel-state" role="status">Loading conversations…</p>';
  if (error)
    return '<div class="home-panel-state" role="alert"><p>Recent conversations could not be loaded.</p><button type="button" class="home-text-button" data-dashboard-action="refresh">Try again</button></div>';
  return `<div class="home-panel-empty" role="status">${dashboardIcon("conversations")}<strong>A fresh start.</strong><p>Your conversations will appear here.</p></div>`;
}

function unreadAvailabilityNotice({ conversations, hasUnavailableReadState }) {
  if (!hasUnavailableReadState) return "";
  if (conversations.some((session) => session.readStateUnavailable)) return "";
  return '<p class="home-refresh-feedback" role="status">Unread status unavailable</p>';
}

export function conversationSummary(sessions, overview, limit) {
  const projection = projectDashboardConversations(sessions, limit);
  return {
    conversations: projection.recentConversations,
    unreadCount: overview?.unreadCount ?? projection.unreadCount,
    hasUnavailableReadState: overview?.hasUnavailableReadState ?? projection.hasUnavailableReadState,
  };
}

export function unreadBadge({ unreadCount, hasUnavailableReadState }) {
  if (hasUnavailableReadState || !Number.isFinite(unreadCount) || unreadCount <= 0) return "";
  return `<span class="home-unread-count" aria-label="${unreadCount} unread messages">${unreadCount.toLocaleString("en-US")}</span>`;
}

export function conversationFeedback(options, summary, showEmpty = true) {
  const notice = unreadAvailabilityNotice(summary);
  const showConversationState = showEmpty || options.loading || options.error;
  if (!summary.conversations.length && showConversationState) return conversationsState(options) + notice;
  if (!options.error) return notice;
  return notice + '<p class="home-refresh-feedback" role="status">Conversations could not be refreshed. <button type="button" class="home-text-button" data-dashboard-action="refresh">Try again</button></p>';
}

export function renderDashboardConversations(options) {
  const summary = conversationSummary(options.sessions, options.overview, 3);
  const header = `<header class="home-panel-header"><h2>${dashboardIcon("conversations")}Recent conversations${unreadBadge(summary)}</h2><button type="button" class="home-text-button" data-dashboard-action="conversations">Open chats${dashboardIcon("arrow")}</button></header>`;
  const feedback = conversationFeedback(options, summary);
  if (!summary.conversations.length) return header + feedback;
  return `${header}<div class="home-panel-rows" aria-label="Recent conversations including unread">${summary.conversations.map(session => conversationRow(session)).join("")}</div>${feedback}`;
}
