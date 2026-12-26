import { hasCompletedConversationAnswer } from "../lib/conversation-final-answer.js";

function element(doc, tag, className, text) {
  const node = doc.createElement(tag);
  node.className = className;
  if (text) node.textContent = text;
  return node;
}

function groupTitle(action, count) {
  if (action === "updated") return count === 1 ? "Memory updated" : count + " memories updated";
  return count === 1 ? "Memory saved" : count + " memories saved";
}

function memoryButton(doc, item, onOpen) {
  const button = element(doc, "button", "session-memory-entry");
  button.setAttribute("type", "button");
  button.dataset.memoryId = item.id;
  const text = element(doc, "span", "session-memory-text", item.text);
  text.setAttribute("dir", "auto");
  button.append(text);
  button.append(element(doc, "span", "session-memory-view", "View memory"));
  button.addEventListener("click", () => onOpen(item.id));
  return button;
}

function memoryGroup(doc, action, title) {
  const group = element(doc, "section", "session-memory-group");
  group.dataset.action = action;
  group.append(element(doc, "h3", "session-memory-title", title));
  return group;
}

// Both surfaces receive current records. Never reconstruct content from the transcript.
function appendGroups(doc, container, items, onOpen) {
  const unique = new Map(items.map((item) => [item.id, item]));
  for (const action of ["created", "updated"]) {
    const rows = [...unique.values()].filter((item) => item.action === action);
    if (!rows.length) continue;
    const group = memoryGroup(doc, action, groupTitle(action, rows.length));
    for (const item of rows) group.append(memoryButton(doc, item, onOpen));
    container.append(group);
  }
}

export function appendMemoryReceipt({
  container, documentRoot, message, events, receipt, onOpen,
}) {
  if (!receipt?.requestId || receipt.requestId !== message.requestId) return;
  if (!hasCompletedConversationAnswer(message, events)) return;
  const items = receipt.items.filter((item) => item.requestId === message.requestId);
  const failed = receipt.status === "failed";
  const card = element(documentRoot, "section", "memory-receipt");
  card.setAttribute("aria-label", "Memory activity for this reply");
  card.dataset.status = receipt.status;
  if (!failed) appendGroups(documentRoot, card, items, onOpen);
  if (!failed && receipt.deleted === true) card.append(memoryGroup(documentRoot, "deleted", "Memory deleted"));
  if (failed || receipt.status === "partial") {
    const notice = failed ? "Could not apply the memory change." : "Some memory changes could not be applied.";
    card.append(element(documentRoot, "p", "session-memory-notice", notice));
  }
  if (card.children.length) container.append(card);
}

function sessionStatus({ loading, error, items }) {
  if (loading) return "Loading session memories…";
  if (error) return "Session memories are unavailable right now.";
  if (!items.length) return "No saved memories are linked to this chat.";
  return "";
}

export function createSessionMemoriesDialog({ host, documentRoot, onClose, onOpen }) {
  const dialog = element(documentRoot, "dialog", "confirmation-dialog session-memories-dialog");
  dialog.setAttribute("aria-label", "Session memories");
  const content = element(documentRoot, "div", "confirmation-content");
  const header = element(documentRoot, "header", "confirmation-heading");
  header.append(element(documentRoot, "h2", "", "Session memories"));
  const close = element(documentRoot, "button", "confirmation-close", "×");
  close.setAttribute("type", "button");
  close.setAttribute("aria-label", "Close session memories");
  close.addEventListener("click", () => onClose());
  header.append(close);
  const status = element(documentRoot, "p", "session-memory-status");
  status.setAttribute("role", "status");
  const list = element(documentRoot, "div", "session-memory-list");
  content.append(header);
  content.append(status);
  content.append(list);
  dialog.append(content);
  host.append(dialog);

  dialog.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  });
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    onClose();
  });

  function render({ open, loading, error, items = [] }) {
    const active = documentRoot.activeElement;
    const focusedId = list.contains(active) ? active.dataset.memoryId : null;
    list.replaceChildren();
    status.textContent = "";
    if (!open) {
      if (dialog.open) dialog.close();
      return;
    }
    status.textContent = sessionStatus({ loading, error, items });
    if (!status.textContent) appendGroups(documentRoot, list, items, onOpen);
    if (!dialog.open) {
      list.scrollTop = 0;
      dialog.showModal();
      close.focus();
      return;
    }
    if (!focusedId) return;
    const buttons = list.querySelectorAll(".session-memory-entry");
    const next = [...buttons].find((button) => button.dataset.memoryId === focusedId);
    (next ?? close).focus({ preventScroll: true });
  }

  return { render };
}
