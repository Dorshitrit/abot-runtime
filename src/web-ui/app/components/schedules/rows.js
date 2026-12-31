import { escapeHtml } from "../../lib/text-format.js";
import { scheduleTimeLabel } from "../../lib/schedule-message.js";
import { scheduleConversationLabel } from "../../lib/schedule-conversation-presentation.js";
import { scheduleDescription, emptyScheduleListMessage } from "../../lib/schedule-presentation.js";
import { scheduleModelIdentities } from "./model-identity.js";
import { scheduleIcon } from "./icons.js";

function stateMarker(state) {
  if (state === "paused") return scheduleIcon("pause");
  if (state === "completed") return scheduleIcon("check");
  if (state === "cancelled") return scheduleIcon("cancelled");
  return '<span class="schedule-dot"></span>';
}

function runTime(job, mixedZones) {
  const once = job.schedule?.kind === "once";
  const next = scheduleTimeLabel(job.nextRunAt, job.timeZone);
  const time = once ? scheduleDescription(job) : next;
  const cadence = once ? "Once" : scheduleDescription(job);
  const zone = mixedZones && job.timeZone ? ` · ${job.timeZone}` : "";
  return `<span class="schedule-cell schedule-time">
    <span>${escapeHtml(time)}</span>
    <span class="schedule-subline">${escapeHtml(cadence + zone)}</span></span>`;
}

function modelCell(model, profileId) {
  const name = model?.label || profileId || "—";
  return `<span class="schedule-cell schedule-model">
    <span dir="auto" title="${escapeHtml(profileId)}">${escapeHtml(name)}</span>
    <span class="schedule-subline">${model?.icon || ""}<span dir="auto">${escapeHtml(model?.provider || "Profile unavailable")}</span></span></span>`;
}

function scheduleRow(job, sessions, models, mixedZones) {
  const conversation = scheduleConversationLabel(job.sessionId, sessions);
  const state = escapeHtml(job.state);
  return `<article class="schedule-row">
    <button type="button" class="schedule-grid schedule-list-item" data-job-id="${escapeHtml(job.id)}" aria-expanded="false">
      <span class="schedule-cell schedule-title">
        <strong dir="auto">${escapeHtml(job.title)}</strong>
        <span class="schedule-subline">${scheduleIcon("chat")}<span dir="auto">${escapeHtml(conversation)}</span></span>
      </span>
      ${runTime(job, mixedZones)}
      ${modelCell(models.get(job.modelProfileId), job.modelProfileId)}
      <span class="schedule-state" data-state="${state}">${stateMarker(job.state)}${state}</span>
      ${scheduleIcon("down")}
    </button></article>`;
}

export function scheduleRows(visible, snapshot) {
  if (!visible.length) {
    return `<div class="schedule-list-empty">${escapeHtml(emptyScheduleListMessage(snapshot))}</div>`;
  }
  const models = scheduleModelIdentities(snapshot.models);
  const zone = commonTimeZone(visible);
  return `<div class="schedule-grid schedule-columns" aria-hidden="true">
      <span>Schedule</span><span>Run time</span><span>Model &amp; provider</span><span>Status</span>
    </div>` + visible.map(job => scheduleRow(job, snapshot.sessions, models, !zone)).join("");
}

export function commonTimeZone(jobs) {
  const zone = jobs[0]?.timeZone;
  return zone && jobs.every(job => job.timeZone === zone) ? zone : "";
}
