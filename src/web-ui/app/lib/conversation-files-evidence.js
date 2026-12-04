import { parseConversationFileReference } from "./conversation-file-reference.js";
import { projectToolActivityEvent } from "./tool-activity-event.js";

// History pages and realtime events share the same recorder. Keep only file receipts
// for the active conversation when unrelated progress rolls out of its event window.
const byWindow = new WeakMap();
function update(receipts, requestId, tool, sequence) {
  if (!tool?.executionId || !["tool.completed", "tool.failed"].includes(tool.name)) return;
  const previous = receipts.get(tool.executionId);
  const reference = tool.ok === true && tool.outcome === "completed" ? parseConversationFileReference(tool.fileReference) : null;
  const direct = reference?.requestId === requestId && reference.executionId === tool.executionId ? reference : null;
  if (!direct && !tool.sandboxCommand && !previous) return;
  if (Number.isSafeInteger(sequence) && previous?.sequence > sequence) return;
  receipts.set(tool.executionId, {direct, sandbox:tool.sandboxCommand === true, sequence});
}

export function rememberConversationFileEvent(events, scope, message, tool) {
  if (!tool || !message.requestId || !scope.environmentId || !scope.sessionId) return;
  if (message.sessionId && message.sessionId !== scope.sessionId) return;
  const environment = message.environmentId || message.environment;
  if (environment && environment !== scope.environmentId) return;
  let window = byWindow.get(events);
  if (!window || window.environmentId !== scope.environmentId || window.sessionId !== scope.sessionId) {
    window = {...scope, requests:new Map()};
    byWindow.set(events, window);
  }
  const receipts = window.requests.get(message.requestId) || new Map();
  update(receipts, message.requestId, tool, message.eventSequence ?? message.seqNo);
  if (receipts.size) window.requests.set(message.requestId, receipts);
}

export function conversationFileEvidence(scope, requestId, events) {
  const window = byWindow.get(events);
  let receipts;
  if (window) {
    if (window.environmentId !== scope.environmentId || window.sessionId !== scope.sessionId)
      return {direct:[], sandbox:[]};
    receipts = window.requests.get(requestId) || new Map();
  } else {
    receipts = new Map();
    for (const event of events) {
      if (event.requestId !== requestId) continue;
      if (event.sessionId && event.sessionId !== scope.sessionId) continue;
      if (event.environmentId && event.environmentId !== scope.environmentId) continue;
      update(receipts, requestId, event.toolActivity || projectToolActivityEvent(event), event.eventSequence ?? event.seqNo);
    }
  }
  const files = new Map(), sandbox = [];
  for (const [executionId, evidence] of receipts) {
    if (evidence.sandbox) sandbox.push(executionId);
    if (!evidence.direct) continue;
    const {rootId, relativePath} = evidence.direct.output;
    files.set(JSON.stringify([rootId, relativePath]), evidence.direct);
  }
  return {direct:[...files.values()], sandbox:sandbox.sort()};
}
