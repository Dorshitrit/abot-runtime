import { isApprovalPresentation } from "./request-lifecycle-view.js";
import { isUserInteractionMessage } from "./user-interaction-event.js";

// Use only file labels already separated from the step by the author.
export function planStepLabel(title) {
  const match = /^(.+?)\s+[·—–]\s+([^\s/\\]+\.[\p{L}\p{N}]+)$/u.exec(title);
  if (!match) return { text: title, file: "" };
  return { text: match[1], file: match[2] };
}

export function planRunState(model, messages, activeRequestId) {
  if (!model) return {};
  const assistant = messages.findLast(
    (message) => message.requestId === model.requestId && message.role === "assistant" &&
      !isUserInteractionMessage(message) && !isApprovalPresentation(message),
  );
  // Only an explicit false on a terminal response denotes a user stop.
  // A restored or incomplete response without the flag is inconclusive.
  return {
    live: activeRequestId === model.requestId && assistant?.streaming !== false,
    stopped: assistant?.streaming === false && assistant.failedResponse === false,
  };
}

function stepState(item, waiting, stopped) {
  if (item.status === "active" && waiting) return "waiting";
  if (item.status === "active" && stopped) return "pending";
  return item.status;
}

function planHeadline(model, waiting, live, stopped) {
  if (waiting) return "Waiting for approval";
  if (stopped) return "Run stopped";
  if (model.previewStatus === "done") return "All steps complete";
  if (live && model.previewStatus === "active") return planStepLabel(model.preview).text;
  if (model.items.some((item) => item.status === "blocked")) return "Blocked";
  return model.summary || model.preview;
}

// A bounded event can expose fewer items than the authoritative count.
// Never draw one segment per visible row for a partial or very large plan.
function planSegments(model, states) {
  if (model.total > 8 || model.total !== states.length) return [];
  const visibleDone = states.filter((state) => state === "done").length;
  if (visibleDone !== model.completed) return [];
  return states;
}

export function presentComposerPlan(model, { waiting, live, stopped }) {
  const states = model.items.map((item) => stepState(item, waiting, stopped));
  const headline = planHeadline(model, waiting, live, stopped);
  const longSummary = model.summary.length > 44;
  const showGoal = !waiting && !stopped && model.previewStatus !== "done";
  const title = longSummary ? (headline === model.summary ? "Steps" : "") : model.summary;
  return {
    headline,
    expanded: showGoal ? title : "",
    description: longSummary ? model.summary : "",
    counter: model.total ? model.completed + " of " + model.total + " done" : "",
    segments: planSegments(model, states),
    states,
  };
}
