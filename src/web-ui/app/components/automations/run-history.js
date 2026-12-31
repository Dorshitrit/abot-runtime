import { escapeHtml, formatTime } from "../../lib/text-format.js";

const RUN_STATUSES = ["pending", "running", "stopping", "succeeded", "completed_with_skips", "failed", "cancelled", "interrupted", "missed"];

export function runRevision(run) {
  return run?.definitionRevision ?? run?.target?.definitionRevision ?? run?.definition?.revision;
}

function renderHistoryFilters(snapshot) {
  const filters = snapshot.runsFilters || {};
  const disabled = snapshot.runsLoading ? " disabled" : "";
  return `<form class="automation-run-filters" data-run-history-filters id="automation-run-history-filters">
    <select name="status" id="automation-run-status-filter" aria-label="Run status">
      <option value="">All statuses</option>${RUN_STATUSES.map((status) => `<option value="${status}"${filters.status === status ? " selected" : ""}>${escapeHtml(status.replaceAll("_", " "))}</option>`).join("")}
    </select>
    <button type="submit" class="workspace-action"${disabled}>Apply</button>
    <details data-disclosure-id="run-date-filter"${filters.from || filters.to ? " open" : ""}>
      <summary>Scheduled dates</summary>
      <label>From<input type="date" name="from" id="automation-run-date-from" value="${escapeHtml(filters.from || "")}" aria-describedby="automation-run-date-help"></label>
      <label>Through<input type="date" name="to" id="automation-run-date-to" value="${escapeHtml(filters.to || "")}" aria-describedby="automation-run-date-help"></label>
      <small id="automation-run-date-help">Dates use your local time.</small>
    </details>
    <button type="button" class="workspace-link" data-reset-run-history${disabled}>Newest</button>
  </form>`;
}

function renderHistoryRow(run, selectedRunId) {
  const status = run.status || "unknown";
  const revision = runRevision(run);
  return `<button type="button" data-select-run="${escapeHtml(run.id)}" data-run-id="${escapeHtml(run.id)}" aria-current="${run.id === selectedRunId}">
    <span class="automation-run-status" data-status="${escapeHtml(status)}">${escapeHtml(status.replaceAll("_", " "))}</span>
    <span class="automation-run-time">${escapeHtml(formatTime(run.scheduledAt || run.startedAt || run.createdAt) || "Run")}</span>
    ${revision ? `<small>Revision ${escapeHtml(revision)}</small>` : ""}
  </button>`;
}

function runHistoryStatus(snapshot, count) {
  if (snapshot.runsLoading) return "Loading…";
  if (snapshot.runsNextCursor) return "Scroll for older runs";
  return count ? "All matching runs loaded" : "";
}

function renderOlderRunsButton(snapshot, canLoadMore) {
  if (!canLoadMore) return "";
  return `<button type="button" class="workspace-action" data-load-more-runs${snapshot.runsLoading ? " disabled" : ""}>${snapshot.runsError ? "Retry" : "Load more"}</button>`;
}

export function renderAutomationRunHistory(snapshot) {
  const runs = Array.isArray(snapshot.runs) ? snapshot.runs : [];
  const filtered = Object.values(snapshot.runsFilters || {}).some(Boolean);
  const noRuns = filtered ? "No runs match these filters." : "No runs yet.";
  const empty = snapshot.runsLoading ? "Loading runs…" : noRuns;
  const canLoadMore = snapshot.runsNextCursor || snapshot.runsError;
  return `<section class="automation-run-history" aria-labelledby="automation-run-history-heading">
    <h4 class="sr-only" id="automation-run-history-heading">Run history · ${runs.length} loaded</h4>
    ${renderHistoryFilters(snapshot)}
    ${snapshot.runsFilterError ? `<p class="automation-run-history-error" role="alert">${escapeHtml(snapshot.runsFilterError)}</p>` : ""}
    <div class="automation-run-choices" id="automation-run-history-list" aria-busy="${Boolean(snapshot.runsLoading)}">${runs.map((run) => renderHistoryRow(run, snapshot.selectedRunId)).join("") || `<p class="automation-muted">${empty}</p>`}</div>
    ${snapshot.selectedRunId && !runs.some((run) => run.id === snapshot.selectedRunId) ? `<p class="automation-muted">The selected report is outside these results and remains open.</p>` : ""}
    <div class="automation-run-history-footer${canLoadMore || snapshot.runsLoading ? "" : " sr-only"}">
      <span role="status">${runHistoryStatus(snapshot, runs.length)}</span>
      ${renderOlderRunsButton(snapshot, canLoadMore)}
    </div>
    ${snapshot.runsError ? `<p class="automation-run-history-error" role="alert">${escapeHtml(snapshot.runsError)}</p>` : ""}
  </section>`;
}

export function revealSelectedAutomationRun(root, { focus = false } = {}) {
  const list = root.querySelector("#automation-run-history-list");
  const selected = list?.querySelector('[aria-current="true"]');
  if (!selected) return;
  if (focus) selected.focus({ preventScroll: true });
  const viewport = list.getBoundingClientRect();
  const row = selected.getBoundingClientRect();
  const top = viewport.top + list.clientTop;
  const bottom = top + list.clientHeight;
  if (row.top < top) list.scrollTop += row.top - top;
  else if (row.bottom > bottom) list.scrollTop += row.bottom - bottom;
}
