import { createAgentHomeBar } from "./home-bar.js";
import { createConversationWindows } from "./conversation-windows.js";
import { renderAgentPortrait, agentStatusLabel } from "./appearance.js";
import { createAgentApprovalDetails } from "./approval-details.js";
import { createConfirmationDialog } from "../confirmation-dialog.js";
import { escapeHtml as html, escapeAttribute as attr } from "../../lib/text-format.js";
import { renderAgentSessionPreview } from "./session-preview.js";
import { createAgentTimeline } from "./conversation-timeline.js";
import { agentSessionPage, renderAgentStop, renderAgentConversation, renderTaskControls, renderAgentApprovals, renderAgentTaskState, renderAgentSessions } from "./conversation.js";
import { isPausedAgentTask, pausedAgentChatBlock } from "./recovery.js";
import { renderAgentOnboarding } from "./onboarding.js";

export function createAgentsWorkspaceView({ root, viewport = window, documentRoot = document, onAttendanceChange = () => {} }) {
  root.innerHTML = `<div data-agents-bar></div>
    <div class="agents-error" data-agents-error role="status"></div>
    <div class="agents-window-layer"></div>
    <div data-agent-backdrop hidden></div>
    <section class="agents-conversation" data-agents-chat hidden aria-label="Agent conversation">${renderAgentConversation()}</section>
    <section class="agents-wizard" data-agents-wizard hidden role="dialog" aria-modal="true" aria-label="Set up your agent"></section>
    <section class="agents-wizard" data-agents-schedules hidden role="dialog" aria-modal="true" aria-label="Agent schedules"></section>
    <section class="agents-wizard agents-draft-migration" data-agents-migration hidden role="dialog" aria-modal="true" aria-label="Saved Agent drafts"></section>
    <section class="agents-archive" data-agents-archive hidden role="dialog" aria-modal="true" aria-label="Archived agents"><header><h2>Archived agents</h2><button type="button" class="agents-close" data-agents-action="close-archived" aria-label="Close archived agents">×</button></header><div data-agent-archive-list></div><p class="agents-error" data-agent-delete-status role="status"></p></section>
  `;
  let currentChat = null;
  const barRoot = root.querySelector("[data-agents-bar]");
  const query = selector => currentChat?.querySelector(selector) || root.querySelector(selector) || barRoot.querySelector(selector);
  const dashboard = root.closest(".home-workspace-content");
  const homeSibling = root.nextElementSibling;
  const windows = new Map();
  let serial = 0;
  const bar = createAgentHomeBar({ root: barRoot, viewport, documentRoot });
  const windowLayer = query(".agents-window-layer");
  const placement = createConversationWindows({
    root, layer: windowLayer, windows, viewport, anchorFor: bar.anchorFor, onExpansionChange: onAttendanceChange,
  });
  const backdrop = query("[data-agent-backdrop]");
  const wizard = query("[data-agents-wizard]");
  let chat = query("[data-agents-chat]");
  const emptyChat = chat;
  let timeline = createAgentTimeline(query("[data-agents-messages]"));
  const renderApprovalDetails = createAgentApprovalDetails({ documentRoot });
  let manage = query("[data-agents-manage]"), sessionIndex = query("[data-agents-session-index]");
  let inspector = query("[data-agents-session-preview]");
  let catalog = [], selected = "", previewMarkup = "";
  let confirmation;
  let sessionPageEnd = null;
  function renderSessionIndex(detail) {
    const sessions = detail.sessions || [];
    const page = agentSessionPage(sessions, sessionPageEnd);
    updateMarkup("[data-agents-sessions]", renderAgentSessions(page.sessions, detail.attempts));
    query("[data-agents-session-count]").textContent = String(sessions.length);
    sessionIndex.hidden = !sessions.length;
    query("[data-session-pages]").hidden = page.older === null && page.newer === null;
    query('[data-session-page="older"]').disabled = page.older === null;
    query('[data-session-page="newer"]').disabled = page.newer === null;
  }
  function turnSessionPage(direction, detail) {
    if (!detail || !["older", "newer"].includes(direction)) return;
    const page = agentSessionPage(detail.sessions, sessionPageEnd);
    const next = page[direction];
    if (next === null) return;
    sessionPageEnd = next === detail.sessions.length ? null : next;
    renderSessionIndex(detail);
    const button = query(`[data-session-page="${direction}"]`);
    if (button.disabled) query("[data-session-page]:not(:disabled)")?.focus();
  }
  let composer = query('textarea[name="message"]');
  let sendButton = query('[data-agents-form="message"] button[type="submit"]');
  let sending = false, pausedChatBlock = null;
  function updateComposerState(detail) {
    pausedChatBlock = pausedAgentChatBlock(detail);
    composer.placeholder = "Talk to your agent…";
    if (isPausedAgentTask(detail)) composer.placeholder = "Chat while the task is paused…";
    if (pausedChatBlock) composer.placeholder = "Draft a message…";
    if (detail?.pendingUserQuestionId) composer.placeholder = "Answer your agent’s question…";
    updateSendLabel();
  }
  function updateSendLabel() {
    sendButton.disabled = sending || Boolean(pausedChatBlock);
    let label = composer.readOnly ? "Retry send" : "Send message";
    if (pausedChatBlock) label = pausedChatBlock;
    if (sending) label = "Sending message";
    sendButton.setAttribute("aria-label", label);
    sendButton.title = label;
  }

  function snapshot() { return { chat, timeline, manage, sessionIndex, inspector, composer, sendButton, sending, pausedChatBlock, sessionPageEnd, previewMarkup }; }
  function adopt(value) {
    ({ chat, timeline, manage, sessionIndex, inspector, composer, sendButton, sending, pausedChatBlock, sessionPageEnd, previewMarkup } = value);
    currentChat = chat;
  }
  let emptyContext;
  function saveContext() { if (windows.has(selected)) windows.get(selected).context = snapshot(); }
  function withWindow(id, operation) {
    const entry = windows.get(id);
    if (!entry) return;
    const before = snapshot(), oldSelected = selected;
    saveContext(); selected = id; adopt(entry.context);
    try { return operation(); }
    finally {
      entry.context = snapshot();
      // Keep scalar changes in the active context; only a background pane needs restoration.
      if (oldSelected !== id) { selected = oldSelected; adopt(before); }
    }
  }
  function raise(id) {
    const entry = windows.get(id); if (!entry) return;
    const ordered = [...windows.values()].filter(value => value !== entry).sort((a,b) => Number(a.node.style.zIndex) - Number(b.node.style.zIndex));
    ordered.push(entry);
    ordered.forEach((value,index) => { value.node.style.zIndex = String(index + 1); value.node.classList.toggle('is-front', value === entry); });
  }
  function activateWindow(id) {
    saveContext(); selected = id || '';
    bar.dismiss();
    if (!id) { adopt(emptyContext); return; }
    let entry=windows.get(id);
    if (!entry) {
      const node=emptyChat.cloneNode(true); node.hidden=false; node.dataset.agentWindow=id;
      const input=node.querySelector('textarea[name="message"]');
      input.id='agentsMessageInput-'+(++serial); node.querySelector('label[for]').htmlFor=input.id;
      node.setAttribute('aria-label', (catalog.find(agent=>agent.id===id)?.definition.name || 'Agent')+' conversation');
      node.querySelector("[data-agents-manage]").addEventListener("toggle", onAttendanceChange);
      windowLayer.append(node);
      currentChat=node; chat=node; timeline=createAgentTimeline(query('[data-agents-messages]'));
      manage=query('[data-agents-manage]'); sessionIndex=query('[data-agents-session-index]'); inspector=query('[data-agents-session-preview]');
      composer=input; sendButton=query('[data-agents-form="message"] button[type="submit"]');
      sending=false; pausedChatBlock=null; sessionPageEnd=null; previewMarkup='';
      entry = { id, node, context: snapshot() };
      windows.set(id, entry);
      updateIdentity(catalog.find(agent => agent.id === id));
      timeline.reset();
      placement.attach(entry);
      bar.setOpen(windows.keys());
    } else adopt(entry.context);
    raise(id);
    syncDialogInert();
  }
  function closeWindow(id) {
    const entry = windows.get(id);
    if (!entry) return;
    entry.node.remove();
    windows.delete(id);
    if (selected === id) { selected = ""; adopt(emptyContext); }
    bar.setOpen(windows.keys());
    placement.layout();
    if (entry.expanded) onAttendanceChange();
  }
  function resetWindows() {
    for (const id of [...windows.keys()]) closeWindow(id);
    activateWindow("");
  }

  const lastMarkup = new WeakMap();
  function updateMarkup(selector, markup) {
    const node = query(selector);
    if (lastMarkup.get(node) !== markup) { node.innerHTML = markup; lastMarkup.set(node, markup); }
  }
  function closeManage() { manage.open = false; sessionIndex.open = false; }
  let active = false;
  const blockedSiblings = new Set();
  function blockDashboard(blocked) {
    if (!blocked) {
      for (const sibling of blockedSiblings) sibling.inert = false;
      blockedSiblings.clear();
      return;
    }
    // The composer is shared with Chat. Only block its Home host, never the form itself.
    const branches = root.hasAttribute("data-agent-overlay") ? [root] : [root, dashboard];
    for (const branch of branches) {
      for (const sibling of branch.parentElement.children) {
        if (sibling !== branch && !sibling.inert) {
          blockedSiblings.add(sibling);
          sibling.inert = true;
        }
      }
    }
  }
  function setOverlayHost(host) {
    if (Boolean(host) === root.hasAttribute("data-agent-overlay")) return false;
    // Keep form state and event listeners, but never leave the previous workspace inert.
    blockDashboard(false);
    root.toggleAttribute("data-agent-overlay", Boolean(host));
    if (host) host.append(root);
    else dashboard.insertBefore(root, homeSibling);
    syncDialogInert();
    placement.layout();
    return true;
  }
  function syncDialogInert() {
    const migrationOpen = !query("[data-agents-migration]").hidden;
    const schedulesOpen = !query("[data-agents-schedules]").hidden;
    const modalOpen = migrationOpen || schedulesOpen || !wizard.hidden;
    const archive = query("[data-agents-archive]");
    const blocked = modalOpen || !archive.hidden;
    if (blocked) bar.dismiss();
    barRoot.inert = active && blocked;
    windowLayer.inert = blocked;
    const changed = backdrop.hidden === blocked;
    backdrop.hidden = !blocked;
    blockDashboard(active && blocked);
    wizard.inert = migrationOpen || schedulesOpen;
    query("[data-agents-schedules]").inert = migrationOpen;
    archive.inert = modalOpen;
    if (changed && active) onAttendanceChange();
  }

  function renderArchive() {
    const archived = catalog.filter(agent => agent.status === "archived");
    const rows = archived.map(agent => {
      const id = attr(agent.id);
      const restore = agent.isDeleting ? "" : `<button type="button" class="agents-plain" data-agent-restore="${id}">Restore</button>`;
      const remove = agent.id === "abot" ? "" : `<button type="button" class="agents-plain agents-destructive" data-agent-delete="${id}">${agent.isDeleting ? "Retry deletion…" : "Delete…"}</button>`;
      return `<div class="agents-archive-row"><span dir="auto">${html(agent.definition.name)}</span>${restore}${remove}</div>`;
    });
    updateMarkup("[data-agent-archive-list]", rows.join("") || "<p>No archived agents.</p>");
  }
  function renderCatalog(agents) {
    catalog = agents;
    bar.renderCatalog(agents);
    // Approval priority can reorder agents without resizing the bar.
    placement.layout();
    if (!query("[data-agents-archive]").hidden) renderArchive();
  }
  function updateIdentity(agent) {
    if (!agent) return;
    const name = agent.definition.name;
    query("[data-agents-chat-name]").textContent = name;
    chat.setAttribute("aria-label", name + " conversation");
    updateMarkup("[data-agent-portrait]", renderAgentPortrait(agent));
  }
  function renderDetail(value) {
    const following = timeline.followsLatest();
    updateComposerState(value);
    updateIdentity(value.agent);
    const stop = renderAgentStop(value);
    updateMarkup("[data-agents-stop]", stop);
    query("[data-agents-stop]").hidden = !stop;
    chat.dataset.workStatus = value.status || "idle";
    query("[data-agents-chat-status]").textContent = value.status === "idle" ? "Ready" : agentStatusLabel({ ...value.agent, workStatus: value.status });
    updateMarkup("[data-agents-approvals]", renderAgentApprovals(value.approvals));
    renderApprovalDetails(query("[data-agents-approvals]"), value.approvals);
    updateMarkup("[data-agents-task-state]", renderAgentTaskState(value));
    updateMarkup("[data-agents-task-controls]", renderTaskControls(value));
    renderSessionIndex(value);
    // Let the task and approval panels take their space before scrolling to the latest update.
    timeline.render(value.messages, value.updates, value.agent.definition.name, following, {
      greeting: value.agent.setupGreeting,
      receivedDelegations: value.receivedDelegations,
      activeMissionId: value.mission?.status === "active" ? value.mission.id : undefined,
    });
  }
  function isAttended() {
    if (!selected || chat.hidden || windowLayer.inert || manage.open || !inspector.hidden || bar.isOpen()) return false;
    if (!chat.classList.contains("is-front") || !chat.offsetWidth) return false;
    const bounds = chat.getBoundingClientRect();
    return chat.contains(documentRoot.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
  }
  emptyContext = snapshot();
  const api = {
    root, dashboard, query, renderCatalog, renderDetail, turnSessionPage, select: activateWindow, closeManage, isAttended,
    barRoot, refreshBar() { bar.renderCatalog(catalog); placement.layout(); }, dismissBar: bar.dismiss,
    closeWindow, resetWindows, raiseWindow: raise, setOverlayHost,
    hasExpandedWindow: () => [...windows.values()].some(entry => entry.expanded),
    forWindow(id) {
      const invoke = (name, ...args) => withWindow(id, () => api[name](...args));
      return Object.fromEntries(['query','renderDetail','draft','busy','error','recovered','isAttentionVisible','focusComposer'].map(name=>[name,(...args)=>invoke(name,...args)]));
    },
    isBackdrop(target) { return target === backdrop || target === dashboard; },
    isAttentionVisible(id, detail) {
      if (!isAttended()) return false;
      if (timeline.isVisible(id)) return true;
      return detail.mission?.waitingReason === "agents_plan_invalid" &&
        (detail.latestPlanNoticeId === id || detail.responsibility?.some((trace) => trace.missionId === detail.mission.id && `plan-notice:${trace.id}` === id));
    },
    focusManage() { manage.querySelector("summary").focus(); },
    setActive(value) {
      active = value;
      if (!active) bar.dismiss();
      placement.setActive(active);
      syncDialogInert();
    },
    focusDialog() {
      if (!active || backdrop.hidden) return;
      const dialog = root.querySelector('[role="dialog"]:not([hidden]):not([inert])');
      if (!dialog?.contains(documentRoot.activeElement)) dialog?.querySelector("button:not(:disabled)")?.focus();
    },
    error(message, inChat = Boolean(selected)) { query(inChat ? "[data-agents-chat-error]" : "[data-agents-error]").textContent = message; },
    draft(value) { composer.value = value.text; composer.readOnly = Boolean(value.pendingId); updateSendLabel(); },
    busy(value) { sending = value; sendButton.setAttribute("aria-busy", String(value)); updateSendLabel(); },
    wizard(state) { wizard.hidden = !state; if (state) wizard.innerHTML = renderAgentOnboarding(state); syncDialogInert(); },
    archive(show) {
      const panel = query("[data-agents-archive]"); panel.hidden = !show; syncDialogInert();
      panel.querySelector("[data-agent-delete-status]").textContent = "";
      if (show) { renderArchive(); panel.querySelector("button")?.focus(); }
    },
    confirmDeletion(message, options) {
      confirmation ??= createConfirmationDialog({ documentRoot });
      return confirmation.confirm(message, options);
    },
    cancelDeletionConfirmation() { confirmation?.cancel(); },
    deletionStatus(message) {
      const panel = wizard.hidden ? query("[data-agents-archive]") : wizard;
      const status = panel.querySelector("[data-agent-delete-status]");
      if (status) status.textContent = message;
    },
    schedules(content) {
      const panel = query("[data-agents-schedules]");
      const restore = panel.hidden || panel.contains(documentRoot.activeElement);
      panel.hidden = !content;
      if (content) panel.innerHTML = content;
      syncDialogInert();
      if (content && restore) panel.querySelector("button")?.focus({ preventScroll: true });
    },
    migration(content) { const panel = query("[data-agents-migration]"); panel.hidden = !content; if (content) panel.innerHTML = content; syncDialogInert(); if (content) panel.querySelector("button")?.focus(); },
    recovered(count) { const button = query('[data-agents-action="recovered-drafts"]'); button.hidden = !count; button.textContent = `Saved drafts (${count})`; },
    session(value) {
      const opening = inspector.hidden && Boolean(value);
      inspector.hidden = !value;
      const markup = value ? renderAgentSessionPreview(value) : "";
      if (markup !== previewMarkup) {
        const hadFocus = inspector.contains(documentRoot.activeElement);
        const scroll = inspector.querySelector(".agents-session-transcript")?.scrollTop || 0;
        inspector.innerHTML = markup;
        const transcript = inspector.querySelector(".agents-session-transcript");
        if (transcript) transcript.scrollTop = scroll;
        if (opening || hadFocus) inspector.querySelector("button")?.focus({ preventScroll: true });
        previewMarkup = markup;
      }
    },
    focusComposer() { composer.focus({ preventScroll: true }); },
    focusAgent: bar.focusAgent,
    dispose() { blockDashboard(false); confirmation?.destroy(); resetWindows(); bar.dispose(); placement.dispose(); },
  };
  return api;
}
