import { displayReasoningMode } from "../lib/reasoning-controls.js";
import { escapeHtml, formatTime, shortId, textOf } from "../lib/text-format.js";
import { activeStreamCount, formatDurationMs, healthValue, latestHealthEvent, logFileAvailability } from "./operations-summary.js";

function metric(label, value, style = "") {
  return `<div class="operations-metric ${style}">
    <dt>${escapeHtml(label)}</dt><dd dir="auto">${escapeHtml(textOf(value) || "—")}</dd>
  </div>`;
}

function runtimeUptime(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "—";
  const seconds = Math.round(ms / 1000);
  const units = [
    [Math.floor(seconds / 86400), "d"],
    [Math.floor(seconds / 3600) % 24, "h"],
    [Math.floor(seconds / 60) % 60, "m"],
    [seconds % 60, "s"],
  ];
  return units.filter(([value]) => value).map(([value, unit]) => value + unit).join(" ") || "0s";
}

export function renderRuntimeStatus({ source, status }) {
  return `<dl class="operations-metrics" aria-label="Runtime status">
    ${metric("Source", source || "runtime")}
    ${metric("Uptime", runtimeUptime(status?.uptimeMs))}
    ${metric("Process ID", status?.pid)}
    ${metric("Node.js", status?.node?.version)}
    ${metric("Trace file", status?.config?.traceFile, "operations-path")}
  </dl>`;
}

export function logDescription(log, refreshedAt) {
  const count = Array.isArray(log?.lines) ? log.lines.length : undefined;
  const lines = count === 1 ? "1 line" : `${count ?? "—"} lines`;
  const availability = logFileAvailability(log?.exists);
  const file = availability === "-" ? "" : `Log file ${availability.toLowerCase()}`;
  return [file, lines, `Updated ${formatTime(refreshedAt)}`].filter(Boolean).join(" · ");
}

function streamRow(request) {
  const environment = request.environment || request.agentId || "—";
  const event = request.lastEventName || request.lastEventType || "—";
  return `<li class="operations-stream">
    <div>
      <strong>${escapeHtml(shortId(request.requestId) || "—")}</strong>
      <span>${escapeHtml(environment)} / ${escapeHtml(shortId(request.sessionId) || "—")}</span>
    </div>
    <div>
      <span>${escapeHtml(event)}</span>
      <span>${escapeHtml(formatDurationMs(request.idleMs))} idle</span>
    </div>
  </li>`;
}

function streamList(details, count) {
  if (details.length) return `<ul class="operations-streams">${details.slice(0, 8).map(streamRow).join("")}</ul>`;
  const message = count === "0" ? "No active streaming requests." : "Stream details are unavailable.";
  return `<p class="operations-muted">${message}</p>`;
}

export function renderSystemHealth(payload, checkedAt) {
  const details = Array.isArray(payload.activeStreamingRequestDetails) ? payload.activeStreamingRequestDetails : [];
  const latest = latestHealthEvent(details);
  const count = activeStreamCount(payload);
  const healthy = typeof payload.ok === "boolean" ? String(payload.ok) : "";
  return `<div class="operations-health">
    <span role="status" data-healthy="${healthy}">${escapeHtml(healthValue(payload.ok))}</span>
    <span class="operations-muted">Checked ${escapeHtml(formatTime(checkedAt))}</span>
  </div>
  <dl class="operations-metrics" aria-label="System health">
    ${metric("Runtime mode", displayReasoningMode(payload.agentMode))}
    ${metric("Latest event", latest?.lastEventName || latest?.lastEventType)}
    ${metric("Latest idle", latest ? formatDurationMs(latest.idleMs) : "—")}
  </dl>
  <section class="operations-activity" aria-labelledby="activeStreamsTitle">
    <h3 id="activeStreamsTitle">Active streams <span>${escapeHtml(count)}</span></h3>
    ${streamList(details, count)}
  </section>`;
}
