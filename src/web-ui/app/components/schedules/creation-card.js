import { scheduleAccess } from "../../lib/schedule-access.js";
import { scheduleTimeLabel } from "../../lib/schedule-message.js";
import { hasCompletedConversationAnswer } from "../../lib/conversation-final-answer.js";

const calendarIcon = '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7.5 3v4M16.5 3v4M3 10h18M9 15l2 2 4-4"/></svg>';
const shieldIcon = '<svg viewBox="0 0 24 24"><path d="M12 2.5c2.8 1.9 5.1 2.6 8 3.1v5.1c0 5.2-3.5 8.6-8 10.8-4.5-2.2-8-5.6-8-10.8V5.6c2.9-.5 5.2-1.2 8-3.1Z"/></svg>';

// A receipt records the original grant. The editor always reads the current Job.
export function appendScheduleCards({
  container, message, events = [], documentRoot, canOpen, onOpen, onEdit,
}) {
  if (!message.requestId || message.streaming || message.role !== "assistant") return;
  const created = new Map();
  for (const event of events) {
    if (event.requestId !== message.requestId) continue;
    const receipt = event.toolActivity?.scheduleCreated;
    if (receipt) created.set(receipt.id, receipt);
  }
  if (!created.size || !hasCompletedConversationAnswer(message, events)) return;

  function element(tag, className, text) {
    const node = documentRoot.createElement(tag);
    node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function icon(svg) {
    const node = element("span", "schedule-receipt-icon");
    node.setAttribute("aria-hidden", "true");
    node.innerHTML = svg;
    return node;
  }

  function appendTiming(heading, receipt) {
    const time = scheduleTimeLabel(receipt.firstRunAt, receipt.timeZone);
    const firstRun = time === "—" ? "" : "First run " + time;
    const summary = [receipt.kind, firstRun && receipt.timeZone].filter(Boolean).join(" · ");
    if (!summary && !firstRun) return;
    const timing = element("div", "schedule-receipt-time", summary);
    if (summary && firstRun) timing.appendChild(element("span", "schedule-receipt-separator", " · "));
    if (firstRun) timing.appendChild(element("span", "schedule-receipt-first-run", firstRun));
    heading.appendChild(timing);
  }

  function action(label, className, callback, receipt) {
    const button = element("button", "schedule-receipt-action " + className, label);
    button.type = "button";
    button.disabled = !canOpen();
    button.setAttribute("aria-label", label + " · " + receipt.title);
    if (button.disabled) button.title = "Schedules require the local Runtime backend.";
    button.addEventListener("click", () => {
      if (canOpen()) callback(receipt.id);
    });
    return button;
  }

  for (const receipt of created.values()) {
    const access = scheduleAccess(receipt.mode);
    if (!access) continue;
    const card = element("section", "schedule-receipt");
    card.dataset.jobId = receipt.id;
    card.dataset.access = receipt.mode;
    card.setAttribute("aria-label", "Schedule created · " + receipt.title);

    const heading = element("div", "schedule-receipt-row schedule-receipt-heading");
    const title = element("strong", "schedule-receipt-title", receipt.title);
    title.dir = "auto";
    heading.append(icon(calendarIcon), title);
    appendTiming(heading, receipt);
    heading.appendChild(action("View schedule", "schedule-view-button", onOpen, receipt));

    const note = element("div", "schedule-receipt-row schedule-receipt-access");
    const label = element("div", "schedule-receipt-label", "Permissions at creation ");
    const mode = receipt.mode === "full_plus" ? "Full+" : access.label;
    label.appendChild(element("strong", "schedule-receipt-mode", mode));
    note.append(
      icon(shieldIcon), label,
      element("p", "schedule-receipt-explanation", access.explanation),
      action("Change permissions", "schedule-permissions-button", onEdit, receipt),
    );
    card.append(heading, note);
    container.appendChild(card);
  }
}
