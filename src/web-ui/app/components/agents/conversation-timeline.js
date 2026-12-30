import { delegationCaption, groupConversationProgress, receivedTaskRows, renderProgress } from "./conversation-progress.js";
import { parseWebSourceUrl } from "../../lib/source-url-policy.js";
import { renderAgentMessages } from "./conversation.js";

// Preserve the full text and existing link policy. Inline code stays inert.
function formatAddresses(row) {
  for (const element of row.querySelectorAll("a, :not(pre) > code")) {
    const address = element.textContent;
    if (address.length < 44 || element.childElementCount) continue;
    const url = parseWebSourceUrl(address);
    if (!url || (element.tagName === "A" && url.href !== element.href)) continue;
    element.classList.add("agents-address");
    element.dir = "ltr";
    element.title = address;
    if (element.tagName === "CODE" && !element.closest("a")) element.tabIndex = 0;
  }
}

// Keep existing message nodes attached while a poll adds a progress row or a final reply.
export function createAgentTimeline(container) {
  const rows = new Map();
  const template = container.ownerDocument.createElement("template");
  function reset() {
    rows.clear();
    container.innerHTML = '<p class="agents-chat-empty">Opening conversation…</p>';
  }
  function followsLatest() {
    return !rows.size || container.scrollHeight - container.scrollTop - container.clientHeight < 40;
  }
  function render(messages = [], updates = [], agentName, nearBottom = followsLatest(), { greeting, activeMissionId, receivedDelegations } = {}) {
    const items = [
      ...messages.map((value) => ({ key: `message:${value.id}`, value, update: false })),
      ...receivedTaskRows(receivedDelegations),
      ...updates.map((value) => ({ key: `progress:${value.id}`, value, update: true })),
    ];
    // Legacy language-only markers have no model reply to show.
    if (typeof greeting?.text === "string" && greeting.text.trim() && typeof greeting.createdAt === "string") {
      const { text, createdAt } = greeting;
      items.push({ key: "setup", value: { id: "setup", role: "assistant", text, createdAt }, update: false });
    }
    // ISO timestamps in both projections come from the server. Stable sort preserves
    // durable message order and keeps a simultaneous status after its originating message.
    items.sort((a, b) => (a.value.createdAt || "").localeCompare(b.value.createdAt || ""));
    const grouped = groupConversationProgress(items, activeMissionId);
    let changed = false;
    if (!rows.size && container.firstChild) container.replaceChildren();
    const retained = new Set(grouped.map((item) => item.key));
    for (const [key, row] of rows) {
      if (!retained.has(key)) { changed = true; row.node.remove(); rows.delete(key); }
    }
    let cursor = container.firstChild;
    for (const item of grouped) {
      const { key, value, update } = item;
      const signature = update ? JSON.stringify([item.live, item.reports, agentName, item.delegation])
        : JSON.stringify([value.role, value.text ?? value.content, agentName, item.delegation, value.createdAt, value.noNewCheck]);
      let row = rows.get(key);
      if (!row || row.signature !== signature) {
        changed = true;
        let node;
        if (update) {
          node = renderProgress(container, row, item, agentName);
        } else if (item.delegation) {
          node = row?.node ?? container.ownerDocument.createElement("div");
          node.className = "agents-progress";
          node.innerHTML = delegationCaption(item.delegation, value.createdAt);
        } else {
          template.innerHTML = renderAgentMessages([value]);
          node = template.content.firstElementChild;
          formatAddresses(node);
          const author = node.querySelector(".agents-message-author");
          if (author && agentName && value.role === "assistant") {
            author.textContent = value.noNewCheck ? agentName + " · No new check" : agentName;
          }
        }
        if (row && row.node !== node) {
          if (cursor === row.node) cursor = node;
          row.node.replaceWith(node);
        }
        row = { node, signature };
        rows.set(key, row);
      }
      if (row.node !== cursor) { changed = true; container.insertBefore(row.node, cursor); }
      cursor = row.node.nextSibling;
    }
    if (changed && nearBottom) container.scrollTop = container.scrollHeight;
  }
  function isVisible(id) {
    const row = rows.get(`message:${id}`)?.node;
    if (!row) return false;
    const bounds = container.getBoundingClientRect(), item = row.getBoundingClientRect();
    return item.height > 0 && item.bottom > bounds.top && item.top < bounds.bottom;
  }
  return { reset, render, isVisible, followsLatest };
}
