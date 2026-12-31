import { scheduleIcon } from "./icons.js";
import { displayReasoningMode } from "../../lib/reasoning-controls.js";
import { toolPermissionModeMeta } from "../../lib/tool-permission-mode.js";
import { updateLiveRegion } from "../../lib/live-region.js";
import { escapeHtml } from "../../lib/text-format.js";
import { scheduleTimeLabel } from "../../lib/schedule-message.js";
import { scheduleErrorMessage } from "../../lib/schedule-errors.js";
import { scheduleConversationLabel } from "../../lib/schedule-conversation-presentation.js";
import {
  canManageSchedule,
  canRunScheduleNow,
  scheduleDescription,
} from "../../lib/schedule-presentation.js";

function fact(label, value) {
  return `<div><dt>${escapeHtml(label)}</dt><dd dir="auto">${escapeHtml(value || "—")}</dd></div>`;
}

function jobInfo(job) {
  return `<details class="schedule-job-info" data-disclosure-id="job:${escapeHtml(job.id)}">
    <summary>
      <span>${scheduleIcon("globe")}<span class="sr-only">Time zone</span>${escapeHtml(job.timeZone)}</span>
      <span><span class="sr-only">Model profile</span><bdi>${escapeHtml(job.modelProfileId)}</bdi></span>
      <span>Mode · ${escapeHtml(displayReasoningMode(job.agentMode, job.reasoningPreference))}</span>
      <span>Tool access · ${escapeHtml(toolPermissionModeMeta(job.toolPermissionMode).label)}</span>
      <span>Schedule info ${scheduleIcon("down")}</span>
    </summary>
    <dl class="schedule-facts">
      ${fact("Schedule", scheduleDescription(job))}
      ${fact("Next run", scheduleTimeLabel(job.nextRunAt, job.timeZone))}
      ${fact("Created", scheduleTimeLabel(job.createdAt, job.timeZone))}
      ${fact("Updated", scheduleTimeLabel(job.updatedAt, job.timeZone))}
      ${fact("Job ID", job.id)}
      ${fact("Revision", job.revision)}
    </dl>
  </details>`;
}

function actionsMarkup(job, snapshot) {
  const disabled = snapshot.mutation ? "disabled" : "";
  const action = (name, label, icon) =>
    `<button type="button" data-job-action="${name}" ${disabled}>${icon ? scheduleIcon(icon) : ""}${label}</button>`;
  const controls = [];
  if (canManageSchedule(job)) controls.push(action("edit", "Edit", "edit"));
  if (canRunScheduleNow(job)) controls.push(action("run-now", "Run now", "play"));
  if (job.state === "active") controls.push(action("pause", "Pause", "pause"));
  if (job.state === "paused") controls.push(action("resume", "Resume", "resume"));
  controls.push(historyMarkup(job, snapshot));
  const conversation = scheduleConversationLabel(job.sessionId, snapshot.sessions);
  controls.push(`<button type="button" data-open-conversation title="${escapeHtml(conversation)}">Open chat<span class="sr-only"> ${escapeHtml(conversation)}</span>${scheduleIcon("arrow-up-right")}</button>`);
  if (canManageSchedule(job))
    controls.push(action("cancel", "Cancel schedule"));
  return controls.join("");
}

function runMarkup(run) {
  const timeZone = run.timeZone;
  return `<article class="schedule-run" data-run-id="${escapeHtml(run.id)}">
    <div class="schedule-run-heading"><strong>${scheduleTimeLabel(run.scheduledAt, timeZone)}</strong><span class="schedule-badge" data-state="${escapeHtml(run.status)}">${escapeHtml(run.status)}</span></div>
    <div class="schedule-run-meta">${run.trigger === "manual" ? "Manual run" : "Scheduled run"}${run.startedAt ? ` · Started ${scheduleTimeLabel(run.startedAt, timeZone)}` : ""}${run.finishedAt ? ` · Finished ${scheduleTimeLabel(run.finishedAt, timeZone)}` : ""}</div>
    <dl class="schedule-facts">${fact("Model", run.modelProfileId)}${fact("Mode", displayReasoningMode(run.agentMode, run.reasoningPreference))}${fact("Tool access", toolPermissionModeMeta(run.toolPermissionMode).label)}${fact("Time zone", run.timeZone)}${fact("Job revision", String(run.jobRevision ?? "—"))}</dl>
    ${run.error ? `<p class="schedule-error" dir="auto">${escapeHtml(run.error)}</p>` : ""}
    ${run.resultText ? `<details class="schedule-result" data-disclosure-id="result:${escapeHtml(run.id)}"><summary>View result</summary><pre dir="auto">${escapeHtml(run.resultText)}</pre></details>` : ""}
    <details class="schedule-prompt-disclosure" data-disclosure-id="run:${escapeHtml(run.id)}"><summary>View invocation prompt</summary><pre dir="auto">${escapeHtml(run.prompt)}</pre></details>
    ${run.requestId ? `<button type="button" class="schedule-text-button" data-open-request="${escapeHtml(run.requestId)}">Open in conversation ↗</button>` : ""}
    <small class="schedule-id">Run ${escapeHtml(run.id)}${run.requestId ? ` · Request ${escapeHtml(run.requestId)}` : ""}</small>
  </article>`;
}

function historyNavigation(snapshot) {
  const latest = snapshot.loadingRuns || !snapshot.runsCursor;
  const newer = snapshot.loadingRuns || !snapshot.runsPreviousCursors?.length;
  const older = snapshot.loadingRuns || !snapshot.runsNextCursor;
  const button = (name, label, disabled) =>
    `<button type="button" data-run-page="${name}" ${disabled ? "disabled" : ""}>${label}</button>`;
  return `<nav class="schedule-history-nav" aria-label="Run history pages">
    ${button("latest", "Newest", latest)}${button("newer", "Newer", newer)}${button("older", "Older", older)}
  </nav>`;
}

function historyMarkup(job, snapshot) {
  const runs = snapshot.runs.map(runMarkup).join("");
  const empty = !runs && !snapshot.loadingRuns && !snapshot.detailError;
  return `<details class="schedule-history" data-disclosure-id="history:${escapeHtml(job.id)}">
    <summary>${scheduleIcon("history")}Run history ${scheduleIcon("down")}</summary>
    <div class="schedule-history-page">
      <div class="schedule-history-bar">
        <span>${snapshot.runs.length} ${snapshot.runs.length === 1 ? "run" : "runs"} on this page</span>
        ${historyNavigation(snapshot)}
      </div>
      ${snapshot.loadingRuns ? '<p role="status">Loading runs…</p>' : ""}
      ${empty ? '<p class="schedule-muted">No recorded runs yet.</p>' : ""}
      ${runs}
    </div>
  </details>`;
}

export function renderScheduleDetails({ root, snapshot, actions }) {
  const job = snapshot.jobs.find((item) => item.id === snapshot.selectedId);
  if (!job) {
    root.classList.add("schedule-details-placeholder");
    updateLiveRegion(
      root,
      `<div class="schedule-detail-empty"><span aria-hidden="true">◷</span><h3>${snapshot.selectedId ? "Schedule unavailable" : "Select a schedule"}</h3><p>${snapshot.selectedId ? "This schedule may have been removed with its conversation." : "See when it runs, manage its settings and follow its results here."}</p></div>`,
    );
    return;
  }
  root.classList.remove("schedule-details-placeholder");
  const markup = `<div class="schedule-detail-body" role="group" aria-label="${escapeHtml(job.title)}">
    <p class="schedule-task-prompt" dir="auto">${escapeHtml(job.prompt)}</p>
    ${jobInfo(job)}
    ${snapshot.detailError ? `<p role="alert" class="schedule-error">${escapeHtml(scheduleErrorMessage(snapshot.detailError))}</p>` : ""}
    <div class="schedule-detail-actions">${actionsMarkup(job, snapshot)}</div>
  </div>`;
  if (!updateLiveRegion(root, markup)) return;
  for (const button of root.querySelectorAll("[data-job-action]")) {
    button.addEventListener("click", () => {
      if (button.dataset.jobAction === "edit") {
        actions.beginEdit(job.id);
        return;
      }
      void actions.action(job.id, button.dataset.jobAction);
    });
  }
  root
    .querySelector("[data-open-conversation]")
    .addEventListener("click", () => actions.openConversation(job.sessionId));
  for (const button of root.querySelectorAll("[data-open-request]")) {
    button.addEventListener("click", () =>
      actions.openConversation(job.sessionId, button.dataset.openRequest),
    );
  }
  const runPageActions = {
    latest: actions.latestRuns,
    newer: actions.newerRuns,
    older: actions.olderRuns,
  };
  for (const button of root.querySelectorAll("[data-run-page]")) {
    button.addEventListener(
      "click",
      () => void runPageActions[button.dataset.runPage](),
    );
  }
}
