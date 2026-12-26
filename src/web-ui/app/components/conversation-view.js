import { createConversationApprovalPresentation } from "./conversation-approval-presentation.js";
import { createConversationInteraction, projectConversationInteractionEntries } from "./conversation-interaction.js";
import { isUserInteractionMessage } from "../lib/user-interaction-event.js";
import { createConversationSchedule } from "./conversation-schedule.js";
import { appendScheduleCards } from "./schedules/creation-card.js";
import { appendMemoryReceipt } from "./session-memories.js";
import { createConversationStatus } from "./conversation-status.js";
import { createConversationCommandStatus } from "./conversation-command-status.js";
import { createConversationReasoning } from "./conversation-reasoning.js";
import { createConversationScroll } from "./conversation-scroll.js";
import { applyTextDirection, renderMarkdown } from "../lib/text-format.js";
import { createConversationWorkTimeline } from "./conversation-work-timeline.js";
import { hasCompletedConversationAnswer } from "../lib/conversation-final-answer.js";
import { createComposerPlan } from "./composer-plan.js";
import { buildComposerPlanModel } from "../lib/composer-plan-model.js";
import { planRunState } from "../lib/composer-plan-presentation.js";
import {
  buildComposerContextWindowModel,
  createComposerContextWindow,
} from "./composer-context-window.js";
import { createMessageAttachments } from "./message-attachments.js";
import { createMessageTimestamp } from "./message-timestamp.js";
import { createMessageLinkPreviews } from "./message-link-previews.js";
import { isApprovalPresentation, projectApprovalContinuations } from "../lib/request-lifecycle-view.js";
import { captureApprovalRejectionFocus } from "./tool-approval-rejection-input.js";

export function createConversationView({
  dom,
  getMessages,
  getActiveRequestId = () => "",
  getCommandRun = () => null,
  isConnected = () => true,
  getActivityForMessage,
  getPendingApproval,
  getPendingApprovals = () => [getPendingApproval?.()].filter(Boolean),
  createApprovalCard,
  copyText,
  notify,
  openSession,
  getEnvironmentId = () => undefined,
  resolveAttachmentUrl = () => "",
  onOpenSchedule = () => {},
  onEditScheduleAccess = onOpenSchedule,
  canOpenSchedule = () => true,
  filePreview = { reset() {}, syncScope() {}, setWorkspace() {} },
  projectChanges, files, sessionMemories,
  loadCommandResults,
  sparkActions = { createNode: () => null },
  scrollBehavior = null,
  preserveMessageHistory = false,
  createActivityView = createConversationWorkTimeline,
  statusPresentation = (model) => model,
  statusPlacement = "bubble",
  emptyState = { title: "What would you like to work on?", copy: "Ask a question, inspect a project, or start a task." },
  showReasoning = true,
  showContextWindow = true,
  documentRoot = document,
  viewport = window,
}) {
  const conversationInteraction = createConversationInteraction({ documentRoot });
  const commandStatus = createConversationCommandStatus({ container: dom.messagesList, getCommandRun, isLatestWindow: () => !historyPager?.hasNewer(), documentRoot });
  const conversationSchedule = createConversationSchedule({
    documentRoot,
    onOpenJob: onOpenSchedule,
    canOpenJob: canOpenSchedule,
  });
  const conversationActivity = createActivityView({
    documentRoot,
    onOpenFile: filePreview.open,
    canOpenFile: filePreview.canOpen,
    createFileChanges: projectChanges?.createFileNode,
    loadCommandResults,
    onVisibilityChange: projectChanges?.activateVisible,
  });
  const conversationReasoning = createConversationReasoning({ documentRoot });
  const conversationStatus = createConversationStatus({
    getActiveRequestId,
    getActivityForMessage,
    isConnected,
    present: statusPresentation,
    documentRoot,
  });
  const composerContextWindow = showContextWindow ? createComposerContextWindow({
    container: dom.composerContextWindow,
    documentRoot,
  }) : { render() {}, reset() {} };
  const composerPlan = createComposerPlan({
    container: dom.composerPlan,
    documentRoot,
  });
  const messageAttachments = createMessageAttachments({
    documentRoot,
    resolveAttachmentUrl,
  });
  let historyPager;
  const scroll = createConversationScroll({
    dom, viewport, scrollBehavior, getHistoryPager: () => historyPager, notify,
  });
  const messageLinkPreviews = createMessageLinkPreviews({
    documentRoot,
    viewport,
    scrollRoot: dom.messagesList,
    onLayoutChange: scroll.onLayoutChange,
  });
  let renderedMessageLayout = "";
  const outsideReasoningBubbles = new Map();
  const viewState = {
    messageRenderTimer: 0,
    thinkingRenderTimer: 0,
  };

  function renderEmptyState() {
    if (emptyState.render) return emptyState.render(dom.messagesList);
    dom.messagesList.innerHTML = `
      <div class="empty-state chat-empty-state">
        <div class="mode-empty-title"></div>
        <div class="mode-empty-copy"></div>
      </div>
    `;
    dom.messagesList.querySelector(".mode-empty-title").textContent = emptyState.title;
    dom.messagesList.querySelector(".mode-empty-copy").textContent = emptyState.copy;
  }

  function createActivityNode(message, updates, activity = getActivityForMessage(message)) {
    const input = {
      requestId: message.requestId,
      streaming: Boolean(message.streaming),
      ...activity,
      updates,
    };
    input.hasFinalAnswer = hasCompletedConversationAnswer(message, input.events);
    return conversationActivity.createNode(input);
  }

  function createMessageNode(message, updates) {
    const progress = conversationActivity.handlesProgressUpdates
      ? null : conversationInteraction.createNode(updates);
    if (isUserInteractionMessage(message)) {
      if (!conversationActivity.handlesProgressUpdates) return progress;
      return createActivityNode({ ...message, streaming: message.requestId === getActiveRequestId() }, updates);
    }
    const scheduleNode = conversationSchedule.createNode(message);
    if (scheduleNode) return scheduleNode;
    if (isApprovalPresentation(message)) return createConversationApprovalPresentation({
      message, updates, activity: createActivityNode(message, updates), progress,
      thinking: showReasoning ? conversationReasoning.createNode(message, { allowEmpty: true }) : null,
      status: conversationStatus.createNode(message), statusPlacement, documentRoot,
    });
    const row = documentRoot.createElement("article");
    row.dataset.messageId = String(message.id);
    row.dataset.requestId = message.requestId || "";
    row.className = `message-row ${message.role === "user" ? "user" : "assistant"}`;
    row.setAttribute(
      "aria-label",
      message.role === "user" ? "Your message" : "ABot response",
    );
    if (message.role !== "user") {
      const avatar = documentRoot.createElement("div");
      avatar.className = "message-avatar";
      avatar.setAttribute("aria-hidden", "true");
      avatar.textContent = "A";
      row.appendChild(avatar);
    }

    const bubble = documentRoot.createElement("div");
    bubble.className = "message-bubble";
    if (message.requestId) bubble.title = `Request ${message.requestId}`;

    const meta = documentRoot.createElement("div");
    meta.className = "message-meta";
    const author = documentRoot.createElement("span");
    author.textContent = message.role === "user" ? "You" : "ABot";
    meta.appendChild(author);
    const timestamp = createMessageTimestamp({
      documentRoot,
      value: message.createdAt,
    });
    if (timestamp) meta.appendChild(timestamp);

    const body = documentRoot.createElement("div");
    body.className = "markdown-body";
    applyTextDirection(body, message.text);
    const references = openSession && message.role === "assistant" && !message.streaming && !message.failedResponse
      ? message.sessionReferences : undefined;
    body.innerHTML = message.text ? renderMarkdown(message.text, references) : "";
    if (references?.length) {
      const environment = getEnvironmentId();
      body.addEventListener("click", async (event) => {
        const button = event.target.closest(".session-reference");
        if (!button || !body.isConnected || environment !== getEnvironmentId()) return;
        const reference = references[button.dataset.sessionReference];
        if (!reference) return;
        try {
          const opened = await openSession(reference.sessionId, {
            requireMessage: true,
            page: {
              targetMessageId: reference.messageId,
              targetCreatedAt: reference.createdAt,
              targetRequestId: reference.requestId,
            },
          });
          if (opened && environment === getEnvironmentId()) scroll.focusMessage(reference.messageId);
        } catch {
          if (environment === getEnvironmentId()) notify("Could not open the referenced message.", "failed");
        }
      });
    }

    bubble.appendChild(meta);
    const attachments = messageAttachments.createNode(message.attachments);
    if (attachments) bubble.appendChild(attachments);

    let activity = null;
    let evidence;
    if (message.role !== "user" && message.requestId) {
      evidence = getActivityForMessage(message);
      activity = createActivityNode(message, updates, evidence);
      if (activity) bubble.appendChild(activity);
    }

    const thinking = showReasoning ? conversationReasoning.createNode(message, { allowEmpty: message.role !== "user" }) : null;
    if (thinking) bubble.appendChild(thinking);

    if (progress) bubble.appendChild(progress);
    bubble.appendChild(body);
    if (evidence?.events) appendScheduleCards({
      container: bubble, message, events: evidence.events, documentRoot,
      canOpen: canOpenSchedule, onOpen: onOpenSchedule, onEdit: onEditScheduleAccess,
    });
    if (sessionMemories && message.role === "assistant") appendMemoryReceipt({
      container: bubble, documentRoot, message, events: evidence?.events,
      receipt: sessionMemories.receipt(message.requestId),
      onOpen: id => sessionMemories.open(message.requestId, id),
    });
    if (message.role === "assistant" && !message.streaming && message.outputStopReason === "max_output_tokens") {
      const note = documentRoot.createElement("p");
      note.className = "message-output-limit";
      note.setAttribute("role", "note");
      note.textContent = "This response was cut short by the output limit.";
      bubble.appendChild(note);
    }
    const status = conversationStatus.createNode(message);
    if (status && statusPlacement === "bubble") bubble.appendChild(status);
    const linkPreviews = messageLinkPreviews.createNode(message);
    if (linkPreviews) bubble.appendChild(linkPreviews);
    if (message.text && !message.streaming) {
      const isUserMessage = message.role === "user";
      const actions = documentRoot.createElement("div");
      actions.className = "message-actions";
      const copyButton = documentRoot.createElement("button");
      copyButton.type = "button";
      copyButton.className = "message-action-button";
      copyButton.textContent = "Copy";
      copyButton.setAttribute("aria-label", isUserMessage ? "Copy message" : "Copy response");
      copyButton.addEventListener("click", () => {
        void copyText(message.text)
          .then(() => notify(isUserMessage ? "Message copied" : "Response copied"))
          .catch(() => notify(isUserMessage ? "Could not copy message" : "Could not copy response", "failed"));
      });
      actions.appendChild(copyButton);
      bubble.appendChild(actions);
    }
    const initiativeAction = sparkActions.createNode(message);
    if (initiativeAction) bubble.appendChild(initiativeAction);
    const changedFiles = files?.nodeFor(message);
    if (changedFiles) bubble.appendChild(changedFiles);
    row.appendChild(bubble);
    if (status && statusPlacement === "outside") {
      const hasOtherVisibleContent = Boolean(message.text || attachments || activity || progress || linkPreviews || initiativeAction);
      const hasVisibleThinking = Boolean(thinking && !thinking.hidden);
      bubble.hidden = !hasOtherVisibleContent && !hasVisibleThinking;
      outsideReasoningBubbles.set(message.id, { bubble, hasOtherVisibleContent });
      row.classList.add("message-status-outside");
      row.appendChild(status);
    }
    return row;
  }

  function renderContextWindow() {
    composerContextWindow.render(
      buildComposerContextWindowModel({
        messages: getMessages(),
        activeRequestId: getActiveRequestId(),
        getActivityForMessage,
      }),
    );
  }

  function render() {
    const position = scroll.capture();
    filePreview.syncScope();
    renderContextWindow();
    const history = getMessages();
    const activeRequestId = getActiveRequestId();
    const plan = buildComposerPlanModel({ messages: history, activeRequestId, getActivityForMessage });
    const messages = preserveMessageHistory ? history : projectApprovalContinuations(history);
    renderedMessageLayout = messageLayoutKey(messages);
    sessionMemories?.sync(messages);
    files?.sync(messages, getActivityForMessage);
    outsideReasoningBubbles.clear();
    projectChanges?.sync({ messages, getActivityForMessage, isLatestWindow: !historyPager?.hasNewer() });
    conversationReasoning.beginRender(messages);
    messageLinkPreviews.reset();
    conversationStatus.reset();
    const restoreRejectionFocus = captureApprovalRejectionFocus(
      dom.messagesList,
      documentRoot,
    );
    dom.messagesList.innerHTML = "";
    if (messages.length === 0) {
      composerPlan.render(plan);
      projectChanges?.finishRender();
      renderEmptyState();
      commandStatus.render();
      scroll.empty();
      return;
    }
    for (const { message, updates } of projectConversationInteractionEntries(messages)) {
      const row = createMessageNode(message, updates);
      row.dataset.createdAt = String(message.createdAt);
      dom.messagesList.appendChild(row);
    }
    projectChanges?.finishRender();
    let approvalCard = null;
    for (const pendingApproval of getPendingApprovals()) {
      const card = createApprovalCard(pendingApproval);
      dom.messagesList.appendChild(card);
      if (!approvalCard && pendingApproval.requestId === plan?.requestId) approvalCard = card;
    }
    composerPlan.render(plan, {
      ...planRunState(plan, history, activeRequestId),
      approvalCard,
    });
    restoreRejectionFocus();
    commandStatus.render();
    historyPager?.renderControls(dom.messagesList);
    scroll.restore(position);
  }

  function renderActivityStatus() {
    const position = scroll.capture();
    conversationStatus.render();
    if (commandStatus.render()) scroll.restore(position);
  }

  function messageLayoutKey(messages) {
    return JSON.stringify(messages.map(({ id, role, kind, streaming }) => [id, role, kind, Boolean(streaming)]));
  }

  function renderThinking() {
    if (!showReasoning) return;
    const messages = preserveMessageHistory ? getMessages() : projectApprovalContinuations(getMessages());
    const canReuseMessageLayout = renderedMessageLayout === messageLayoutKey(messages);
    if (!canReuseMessageLayout) {
      render();
      return;
    }
    const position = scroll.capture();
    if (!conversationReasoning.update(messages)) return;
    for (const message of messages) {
      const host = outsideReasoningBubbles.get(message.id);
      if (!host) continue;
      host.bubble.hidden = !host.hasOtherVisibleContent && !message.thinkingText;
    }
    scroll.restore(position);
  }

  function scheduleThinkingRender() {
    if (viewState.thinkingRenderTimer) return;
    viewState.thinkingRenderTimer = viewport.setTimeout(() => {
      viewState.thinkingRenderTimer = 0;
      renderThinking();
    }, 180);
  }

  function scheduleMessageRender() {
    if (viewState.messageRenderTimer) return;
    viewState.messageRenderTimer = viewport.setTimeout(() => {
      viewState.messageRenderTimer = 0;
      render();
    }, 72);
  }

  function cancelScheduledMessageRender() {
    if (!viewState.messageRenderTimer) return;
    viewport.clearTimeout(viewState.messageRenderTimer);
    viewState.messageRenderTimer = 0;
  }

  function cancelScheduledThinkingRender() {
    if (!viewState.thinkingRenderTimer) return;
    viewport.clearTimeout(viewState.thinkingRenderTimer);
    viewState.thinkingRenderTimer = 0;
  }

  function reset({ preserveProjectChanges = false } = {}) {
    renderedMessageLayout = "";
    outsideReasoningBubbles.clear();
    filePreview.reset();
    files?.reset();
    sessionMemories?.reset();
    if (!preserveProjectChanges) projectChanges?.reset();
    cancelScheduledMessageRender();
    cancelScheduledThinkingRender();
    conversationActivity.reset();
    conversationReasoning.reset();
    conversationStatus.reset();
    conversationSchedule.reset();
    composerContextWindow.reset();
    composerPlan.reset();
    scroll.reset();
    messageLinkPreviews.reset();
  }

  return {
    preserveScroll: scroll.preserveScroll,
    setHistoryPager: (pager) => { historyPager = pager; },
    setWorkspace(workspace) {
      filePreview.setWorkspace(workspace);
      projectChanges?.setWorkspace(workspace);
      files?.setWorkspace(workspace);
      sessionMemories?.setWorkspace(workspace, getMessages());
    },
    closeFilePreview: () => { filePreview.reset(); projectChanges?.reset(); },
    bind: scroll.bind,
    cancelScheduledMessageRender,
    cancelScheduledThinkingRender,
    render,
    renderActivityStatus,
    renderContextWindow,
    reset,
    scheduleMessageRender,
    scheduleThinkingRender,
  };
}
