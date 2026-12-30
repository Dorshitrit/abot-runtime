import { getDashboardJobTemplates } from "../../lib/dashboard-job-templates.js";
import { projectDashboardActivity, recentDashboardRows } from "../../lib/dashboard-presentation.js";
import { updateLiveRegion } from "../../lib/live-region.js";
import { activityFeedback, activityRow, renderDashboardActivity } from "./activity.js";
import { dashboardIcon } from "./icons.js";
import {
  conversationFeedback, conversationRow, conversationSummary, renderDashboardConversations, unreadBadge,
} from "./recent-conversations.js";

const filters = { all: "All", chats: "Chats", jobs: "Jobs" };
const rowLimit = 4;

function recentHeader(filter, summary, supported) {
  const disabled = supported ? "" : "disabled";
  const buttons = Object.entries(filters).map(([id, label]) =>
    `<button type="button" class="home-text-button" data-recent-filter="${id}" aria-pressed="${id === filter}" ${id === "jobs" ? disabled : ""}>${label}</button>`
  ).join("");
  return `<header class="home-panel-header">
    <h2>Recent${unreadBadge(summary)}</h2>
    <div class="home-recent-filters" role="group" aria-label="Filter recent activity">${buttons}</div>
    <button type="button" class="home-text-button" data-dashboard-action="conversations">All chats${dashboardIcon("arrow")}</button>
    <button type="button" class="home-text-button" data-dashboard-action="jobs" ${disabled}>All jobs${dashboardIcon("arrow")}</button>
  </header>`;
}

function renderRecentRow({ session, run }, latestChat) {
  const arrow = '<span class="home-row-next" aria-hidden="true"></span>';
  if (run) return activityRow(run, arrow);
  if (session !== latestChat) return conversationRow(session, arrow);
  return conversationRow(session, `<span class="home-row-resume">Resume${dashboardIcon("arrow")}</span>`);
}

function recentMarkup(chats, jobs, filter) {
  const summary = conversationSummary(chats.sessions, chats.overview, rowLimit);
  const runs = jobs.supported ? projectDashboardActivity(jobs.runs, rowLimit) : [];
  const rows = recentDashboardRows(summary.conversations, runs, filter, rowLimit);
  const markup = rows.map(row => renderRecentRow(row, summary.conversations[0])).join("");
  const visibleChats = rows.filter(row => row.session).map(row => row.session);
  const chatStatus = filter === "jobs" ? "" : conversationFeedback(chats, {
    ...summary, conversations: visibleChats,
  }, !rows.length);
  const jobStatus = filter === "chats" ? "" : activityFeedback(jobs, runs.length > 0, !rows.length);
  return `${recentHeader(filter, summary, jobs.supported)}<div class="home-recent-list">${markup}</div>${chatStatus}${jobStatus}`;
}

function recentBusy(chats, jobs, filter) {
  if (filter === "chats") return chats.loading;
  if (filter === "jobs") return jobs.loading;
  return chats.loading || jobs.loading;
}

/** One combined list on desktop. Compact dialogs borrow the same two hosts. */
export function createDashboardRecent({ conversations, activity, getSnapshot }) {
  let filter = "all";
  let environmentId;
  let compact = false;

  function render() {
    const snapshot = getSnapshot();
    if (snapshot.composerAvailable === false) return;
    const chats = {
      sessions: snapshot.sessionOverview?.sessions ?? snapshot.sessions,
      overview: snapshot.sessionOverview,
      loading: Boolean(snapshot.loadingSessions),
      error: snapshot.sessionsError,
    };
    const jobs = {
      runs: snapshot.runs,
      loading: Boolean(snapshot.loadingActivity),
      error: snapshot.activityError,
      supported: snapshot.supportsSchedules !== false,
      templates: getDashboardJobTemplates(),
    };
    if (environmentId !== snapshot.environmentId) filter = "all";
    environmentId = snapshot.environmentId;
    if (filter === "jobs" && !jobs.supported) filter = "all";
    activity.hidden = !compact;
    activity.setAttribute("aria-busy", String(jobs.loading));
    conversations.setAttribute("aria-label", compact ? "Recent conversations" : "Recent conversations and jobs");
    conversations.setAttribute("aria-busy", String(compact ? chats.loading : recentBusy(chats, jobs, filter)));
    updateLiveRegion(activity, compact ? renderDashboardActivity(jobs) : "");
    updateLiveRegion(conversations, compact ? renderDashboardConversations(chats) : recentMarkup(chats, jobs, filter));
  }

  conversations.addEventListener("click", event => {
    const button = event.target.closest("button[data-recent-filter]");
    if (!button || button.disabled || compact) return;
    filter = button.dataset.recentFilter;
    render();
  });
  return {
    render,
    jobsControl: () => conversations.querySelector('[data-recent-filter="jobs"]'),
    setCompact(value) { compact = value; render(); },
  };
}
