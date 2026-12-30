import { escapeAttribute as attr, escapeHtml as html } from "../../lib/text-format.js";

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
function time(value) {
  const at = new Date(value);
  if (!Number.isFinite(at.getTime())) return "";
  return `<time datetime="${attr(value)}" title="${attr(at.toLocaleString())}">${html(clock.format(at))}</time>`;
}

// Delivery facts stay separate from public progress and never count as work or a reply to the user.
export function receivedTaskRows(received = []) {
  const tasks = new Map();
  for (const { missionId, from, receivedAt, status } of received) {
    if (!missionId || !from || !receivedAt) continue;
    tasks.set(missionId, {
      key: `delegation:${missionId}`, value: { missionId, createdAt: receivedAt }, delegation: { from, status },
    });
  }
  return [...tasks.values()];
}

export function delegationCaption({ from, status }, receivedAt) {
  const sender = `<bdi>${html(from)}</bdi>`;
  const outcome = { reply_sent: "Reply sent", cancelled: "Cancelled", stopped: "Stopped" };
  const label = Object.hasOwn(outcome, status) ? outcome[status] : "Status unknown";
  const caption = status === "received" ? `Task received from ${sender}` : `Task from ${sender} · ${label}`;
  return `<span class="agents-delegation"><span>${caption}</span>${receivedAt ? time(receivedAt) : ""}</span>`;
}

// The server sends reports in chronological order. An intervening message closes the preview.
export function hasLiveProgress(detail) {
  const report = detail.updates?.at(-1);
  return detail.mission?.status === "active" && report?.missionId === detail.mission.id &&
    Boolean(report?.createdAt) && report.createdAt >= (detail.messages?.at(-1)?.createdAt || "");
}

// Combine only uninterrupted progress from one mission. User input and replies stay in place.
export function groupConversationProgress(items, activeMissionId) {
  const rows = [];
  for (const item of items) {
    if (!item.update) {
      rows.push(item);
      continue;
    }
    const last = rows.at(-1);
    const sameMission = item.value.missionId && last?.value.missionId === item.value.missionId;
    if (sameMission && last.update) {
      last.reports.push(item.value);
      continue;
    }
    // Fold an adjacent receipt into Activity, without moving it past intervening user messages.
    const delegation = sameMission && last.delegation ? rows.pop().delegation : undefined;
    rows.push({ ...item, reports: [item.value], delegation });
  }
  const tail = rows.at(-1);
  if (tail?.update && activeMissionId && tail.value.missionId === activeMissionId) tail.live = true;
  return rows;
}

const pulse = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M2 10h4l2-6 4 12 2-6h4"/></svg>';
const chevron = '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5 8 5 5 5-5"/></svg>';

export function progressContent({ reports, live, delegation }, agentName) {
  const latest = reports.at(-1);
  const author = report => html(report.sourceAgentName || agentName || "Agent");
  const title = live ? `<bdi class="agents-progress-source">${author(latest)}</bdi>` : "";
  const count = reports.length === 1 ? "1 update" : reports.length + " updates";
  const summary = `${delegation ? delegationCaption(delegation) : ""}<span class="agents-progress-heading">${pulse}${title}<bdi class="agents-progress-title">Activity</bdi>
      <span class="agents-progress-count">${count}</span>${time(latest.createdAt)}${chevron}</span>
    ${live ? `<span class="agents-progress-preview" dir="auto">${html(latest.text)}</span>` : ""}`;
  const history = reports.map(report => `<li data-agent-update="${attr(report.id)}">
    <div><bdi>${author(report)}</bdi>${time(report.createdAt)}</div>
    <p dir="auto">${html(report.text)}</p>
  </li>`).join("");
  return { summary, history };
}

// Keep the same disclosure and summary nodes so a poll preserves open state and keyboard focus.
export function renderProgress(container, row, item, agentName) {
  const node = row?.node ?? container.ownerDocument.createElement("details");
  if (!row) node.innerHTML = '<summary></summary><ol></ol>';
  node.className = item.live ? "agents-progress is-live" : "agents-progress";
  const { summary, history } = progressContent(item, agentName);
  node.querySelector("summary").innerHTML = summary;
  node.querySelector("ol").innerHTML = history;
  return node;
}
