import { createConversationApprovalPresentation } from "./conversation-approval-presentation.js";
import { createConversationInteraction, projectConversationInteractionEntries } from "./conversation-interaction.js";
import { isUserInteractionMessage } from "../lib/user-interaction-event.js";
import { createConversationSchedule } from "./conversation-schedule.js";
import { createConversationStatus } from "./conversation-status.js";
import { createConversationCommandStatus } from "./conversation-command-status.js";
import { createConversationReasoning } from "./conversation-reasoning.js";
import { isNearScrollEnd, pinScrollToEnd } from "../ui-behavior.js";
import { applyTextDirection, renderMarkdown } from "../lib/text-format.js";
import { createConversationWorkTimeline } from "./conversation-work-timeline.js";
import { hasCompletedConversationAnswer } from "../lib/conversation-final-answer.js";
import { createComposerPlan } from "./composer-plan.js";
import { buildComposerPlanModel } from "../lib/composer-plan-model.js";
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
  resolveAttachmentUrl = () => "",
  onOpenSchedule = () => {},
  canOpenSchedule = () => true,
  filePreview = { reset() {}, syncScope() {}, setWorkspace() {} },
  projectChanges, files,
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
  const messageLinkPreviews = createMessageLinkPreviews({
    documentRoot,
    viewport,
    scrollRoot: dom.messagesList,
    onLayoutChange: () => {
      if (scrollBehavior) { scrollBehavior.onLayoutChange?.(); return; }
      if (viewState.followMessages) scrollToEnd();
    },
  });
  let historyPager;
  let holdingPosition = false;
  let renderedMessageLayout = "";
  const outsideReasoningBubbles = new Map();
  const viewState = {
    followMessages: true,
    messageRenderTimer: 0,
    thinkingRenderTimer: 0,
    scrollSettleVersion: 0,
    bound: false,
  };

  function updateJumpToLatest() {
    const hasOverflow =
      dom.messagesList.scrollHeight > dom.messagesList.clientHeight + 24;
    dom.jumpToLatestButton.hidden = !historyPager?.hasNewer() && (viewState.followMessages || !hasOverflow);
  }

  function scrollToEnd() {
    if (scrollBehavior) return scrollBehavior.toEnd();
    viewState.followMessages = true;
    pinScrollToEnd(dom.messagesList);
    updateJumpToLatest();
    const settleVersion = ++viewState.scrollSettleVersion;
    viewport.requestAnimationFrame(() => {
      if (
        !viewState.followMessages ||
        settleVersion !== viewState.scrollSettleVersion
      ) {
        return;
      }
      pinScrollToEnd(dom.messagesList);
      viewport.requestAnimationFrame(() => {
        if (
          !viewState.followMessages ||
          settleVersion !== viewState.scrollSettleVersion
        ) {
          return;
        }
        pinScrollToEnd(dom.messagesList);
        updateJumpToLatest();
      });
    });
  }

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

  function createActivityNode(message, updates) {
    const input = {
      requestId: message.requestId,
      streaming: Boolean(message.streaming),
      ...getActivityForMessage(message),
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
    body.innerHTML = message.text ? renderMarkdown(message.text) : "";

    bubble.appendChild(meta);
    const attachments = messageAttachments.createNode(message.attachments);
    if (attachments) bubble.appendChild(attachments);

    let activity = null;
    if (message.role !== "user" && message.requestId) {
      activity = createActivityNode(message, updates);
      if (activity) bubble.appendChild(activity);
    }

    const thinking = showReasoning ? conversationReasoning.createNode(message, { allowEmpty: message.role !== "user" }) : null;
    if (thinking) bubble.appendChild(thinking);

    if (progress) bubble.appendChild(progress);
    bubble.appendChild(body);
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
    filePreview.syncScope();
    renderContextWindow();
    composerPlan.render(
      buildComposerPlanModel({
        messages: getMessages(),
        activeRequestId: getActiveRequestId(),
        getActivityForMessage,
      }),
    );
    const previousScrollTop = dom.messagesList.scrollTop;
    const shouldFollow = shouldFollowMessageUpdates();
    const messages = preserveMessageHistory ? getMessages() : projectApprovalContinuations(getMessages());
    renderedMessageLayout = messageLayoutKey(messages);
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
      projectChanges?.finishRender();
      renderEmptyState();
      commandStatus.render();
      viewState.followMessages = true;
      updateJumpToLatest();
      scrollBehavior?.afterRender();
      return;
    }
    for (const { message, updates } of projectConversationInteractionEntries(messages)) {
      const row = createMessageNode(message, updates);
      row.dataset.createdAt = String(message.createdAt);
      dom.messagesList.appendChild(row);
    }
    projectChanges?.finishRender();
    for (const pendingApproval of getPendingApprovals()) {
      dom.messagesList.appendChild(createApprovalCard(pendingApproval));
    }
    restoreRejectionFocus();
    commandStatus.render();
    historyPager?.renderControls(dom.messagesList);
    restoreScrollAfterRender(previousScrollTop, shouldFollow);
  }

  function shouldFollowMessageUpdates() {
    if (holdingPosition) return false;
    if (historyPager?.hasNewer()) return false;
    return viewState.followMessages || isNearScrollEnd(dom.messagesList);
  }

  function renderActivityStatus() {
    const previousScrollTop = dom.messagesList.scrollTop;
    const shouldFollow = shouldFollowMessageUpdates();
    conversationStatus.render();
    if (commandStatus.render()) restoreScrollAfterRender(previousScrollTop, shouldFollow);
  }

  function restoreScrollAfterRender(previousScrollTop, shouldFollow) {
    if (scrollBehavior) {
      scrollBehavior.afterRender();
      if (historyPager?.hasNewer()) dom.jumpToLatestButton.hidden = false;
      return;
    }
    if (shouldFollow) {
      scrollToEnd();
      return;
    }
    dom.messagesList.scrollTop = previousScrollTop;
    viewState.followMessages = false;
    updateJumpToLatest();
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
    const previousScrollTop = dom.messagesList.scrollTop;
    const shouldFollow = shouldFollowMessageUpdates();
    if (!conversationReasoning.update(messages)) return;
    for (const message of messages) {
      const host = outsideReasoningBubbles.get(message.id);
      if (!host) continue;
      host.bubble.hidden = !host.hasOtherVisibleContent && !message.thinkingText;
    }
    restoreScrollAfterRender(previousScrollTop, shouldFollow);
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

  function preserveScroll(change) {
    const root = dom.messagesList;
    const bounds = root.getBoundingClientRect();
    const anchor = [...root.querySelectorAll("[data-message-id]")].find((node) => node.getBoundingClientRect().bottom > bounds.top);
    const id = anchor?.dataset.messageId;
    const offset = anchor?.getBoundingClientRect().top ?? 0;
    const previousTop = root.scrollTop;
    holdingPosition = true; viewState.followMessages = false; viewState.scrollSettleVersion += 1;
    change();
    const restored = [...root.querySelectorAll("[data-message-id]")].find((node) => node.dataset.messageId === id);
    root.scrollTop = restored ? root.scrollTop + restored.getBoundingClientRect().top - offset : previousTop;
    scrollBehavior?.preservePosition?.();
    updateJumpToLatest();
  }

  function reset({ preserveProjectChanges = false } = {}) {
    holdingPosition = false;
    renderedMessageLayout = "";
    outsideReasoningBubbles.clear();
    filePreview.reset();
    files?.reset();
    if (!preserveProjectChanges) projectChanges?.reset();
    viewState.followMessages = true;
    viewState.scrollSettleVersion += 1;
    cancelScheduledMessageRender();
    cancelScheduledThinkingRender();
    conversationActivity.reset();
    conversationReasoning.reset();
    conversationStatus.reset();
    conversationSchedule.reset();
    composerContextWindow.reset();
    composerPlan.reset();
    messageLinkPreviews.reset();
  }

  function jumpToLatest() {
    if (!historyPager?.hasNewer()) { scrollToEnd(); return; }
    void historyPager.latest().then(scrollToEnd).catch(() => notify("Could not load latest messages", "failed"));
  }

  function bind() {
    if (viewState.bound) return;
    viewState.bound = true;
    dom.jumpToLatestButton.addEventListener("click", jumpToLatest);
    dom.messagesList.addEventListener("scroll", () => {
      holdingPosition = false;
      if (scrollBehavior) return;
      viewState.followMessages = !historyPager?.hasNewer() && isNearScrollEnd(dom.messagesList);
      if (!viewState.followMessages) viewState.scrollSettleVersion += 1;
      updateJumpToLatest();
    });
  }

  return {
    preserveScroll,
    setHistoryPager: (pager) => { historyPager = pager; },
    setWorkspace(workspace) {
      filePreview.setWorkspace(workspace);
      projectChanges?.setWorkspace(workspace);
      files?.setWorkspace(workspace);
    },
    closeFilePreview: () => { filePreview.reset(); projectChanges?.reset(); },
    bind,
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
