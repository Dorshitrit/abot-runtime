import { createSessionMemoriesDialog } from "../components/session-memories.js";
import { hasCompletedConversationAnswer } from "../lib/conversation-final-answer.js";

function receiptsByRequest({ items, failedRequestIds, deletedRequestIds = [] }) {
  const receipts = new Map();
  for (const item of items) {
    const requestId = item.requestId;
    if (!receipts.has(requestId)) receipts.set(requestId, { requestId, items: [], status: "saved" });
    receipts.get(requestId).items.push(item);
  }
  for (const requestId of deletedRequestIds) {
    const receipt = receipts.get(requestId) ?? { requestId, items: [], status: "deleted" };
    receipt.deleted = true;
    receipts.set(requestId, receipt);
  }
  for (const requestId of failedRequestIds) {
    const receipt = receipts.get(requestId);
    if (receipt) receipt.status = "partial";
    else receipts.set(requestId, { requestId, items: [], status: "failed" });
  }
  return receipts;
}

function sameReceipts(previous, next) {
  if (previous.size !== next.size) return false;
  for (const [id, receipt] of next) {
    const old = previous.get(id);
    if (old?.status !== receipt.status || old.items.length !== receipt.items.length) return false;
    if (old.deleted !== receipt.deleted) return false;
    if (receipt.items.some((item, i) => {
      const before = old.items[i];
      return item.id !== before.id || item.text !== before.text || item.action !== before.action;
    })) return false;
  }
  return true;
}

// The sidebar can open a different session without changing the conversation underneath it.
function createReader({ client, getEnvironmentId, viewport, display }) {
  let current;
  let timer;
  let delay;
  function reset() {
    viewport.clearTimeout(timer);
    current?.controller.abort();
    current = null;
  }
  function isCurrent(read) {
    return current === read && read.environmentId === getEnvironmentId();
  }
  async function load(read) {
    if (!isCurrent(read)) return;
    let result;
    try {
      result = await client.listSessionMemories({
        sessionId: read.sessionId, environmentId: read.environmentId, signal: read.controller.signal,
      });
    } catch {
      if (isCurrent(read)) display({ items: [], failedRequestIds: [], error: true });
      return;
    }
    if (!isCurrent(read)) return;
    display(result);
    // Only poll while the owner's detached queue has a save for this chat.
    if (result.pending && isCurrent(read)) {
      timer = viewport.setTimeout(() => load(read), delay);
      delay = Math.min(3000, delay * 2);
    }
  }
  function start(sessionId) {
    reset();
    delay = 250;
    current = { sessionId, environmentId: getEnvironmentId(), controller: new AbortController() };
    void load(current);
  }
  return {
    start, reset,
    refresh() { if (current && isCurrent(current)) start(current.sessionId); },
    sessionId: () => current && isCurrent(current) ? current.sessionId : "",
  };
}

export function createSessionMemoriesFeature({
  client, getEnvironmentId, getSessionId, renderMessages, openRecord,
  documentRoot = document, viewport = window, createDialog = createSessionMemoriesDialog,
}) {
  let dialog;
  let dialogItems = [];
  let receipts = new Map();
  let lastReply = "";
  let inChat = true;
  const supported = () => client.supportsSessionMemories?.() === true;
  const chat = createReader({
    client, getEnvironmentId, viewport,
    display(result) {
      if (chat.sessionId() !== getSessionId()) return;
      const next = receiptsByRequest(result);
      const changed = !sameReceipts(receipts, next);
      receipts = next;
      if (changed) renderMessages();
    },
  });
  const sidebar = createReader({
    client, getEnvironmentId, viewport,
    display({ items, error, pending }) {
      dialogItems = items;
      dialog.render({ open: true, items, error, loading: pending && !items.length });
    },
  });

  function close() {
    sidebar.reset();
    dialogItems = [];
    dialog?.render({ open: false });
  }
  function show(sessionId) {
    if (!supported() || !sessionId) return;
    dialog ??= createDialog({
      host: documentRoot.body, documentRoot, onClose: close,
      onOpen(id) {
        const record = dialogItems.find(item => item.id === id);
        if (!record || !sidebar.sessionId()) return;
        close();
        void openRecord(record);
      },
    });
    dialogItems = [];
    dialog.render({ open: true, loading: true });
    sidebar.start(sessionId);
  }

  function clearChat() {
    chat.reset();
    receipts.clear();
    lastReply = "";
  }
  function sync(messages) {
    if (!inChat || !supported()) return;
    const sessionId = getSessionId();
    if (!sidebar.sessionId() && dialogItems.length) close();
    if (sessionId !== chat.sessionId()) clearChat();
    const reply = messages.findLast(message => message.requestId && hasCompletedConversationAnswer(message));
    if (!sessionId || !reply) return clearChat();
    if (lastReply === reply.requestId) return;
    lastReply = reply.requestId;
    chat.start(sessionId);
  }
  function refresh() {
    chat.refresh();
    sidebar.refresh();
  }
  return {
    supported, show, sync, refresh,
    handleRealtime(message) {
      if ((message.environmentId || message.environment) !== getEnvironmentId()) return;
      const sessionsChanged = message.type === "workspace_changed" && message.resources?.includes("sessions");
      if (sessionsChanged || message.type === "learning.changed") refresh();
    },
    reset() { clearChat(); close(); },
    setWorkspace(workspace, messages) {
      const active = workspace === "chat";
      if (active === inChat) return;
      inChat = active;
      if (active) sync(messages);
      else {
        const hadCards = receipts.size > 0;
        clearChat();
        close();
        if (hadCards) renderMessages();
      }
    },
    receipt(requestId) {
      if (chat.sessionId() === getSessionId()) return receipts.get(requestId);
    },
    open(requestId, id) {
      if (chat.sessionId() !== getSessionId()) return;
      const item = receipts.get(requestId)?.items.find(row => row.id === id);
      if (item) void openRecord(item);
    },
  };
}
