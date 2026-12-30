import { createToolApprovalCard } from "../tool-approval-card.js";
import { formatEventDetail } from "../../lib/event-presentation.js";
import { projectToolActivityEvent } from "../../lib/tool-activity-event.js";
import { textOf } from "../../lib/text-format.js";
import { approvalRejectionIdentity as approvalKey } from "../../lib/tool-approval-rejection-drafts.js";
import { captureApprovalRejectionFocus } from "../tool-approval-rejection-input.js";
import { dashboardIcon } from "./icons.js";

const views = new WeakMap();

export function dashboardApprovalIndex(root) {
  return views.get(root)?.index ?? 0;
}

export function hasPendingDashboardApprovals(snapshot) {
  return Boolean(snapshot.approvals?.length);
}

function hasDashboardApprovalContent(snapshot) {
  if (hasPendingDashboardApprovals(snapshot)) return true;
  if (snapshot.supportsToolApprovals === false) return false;
  return Boolean(snapshot.approvalsError || snapshot.approvalDecisionError);
}

function approvalConversationTitle(approval, sessions = []) {
  const session = sessions.find(
    (candidate) => candidate.id === approval.sessionId,
  );
  return textOf(session?.displayName || session?.title || approval.sessionId);
}

function isolatedText(documentRoot, text) {
  const label = documentRoot.createElement("bdi");
  label.setAttribute("dir", "auto");
  label.textContent = text;
  return label;
}

// Keep the request and its origin visible even when the user folds the
// recorded inputs. The shared card still owns all evidence and decisions.
function groupApprovalContext(card, conversation, documentRoot) {
  const header = card.querySelector(".approval-message-header");
  const tool = header.querySelector(".approval-message-title");
  const details = card.querySelector(".approval-message-explanation");
  const intent = details.querySelector(".approval-message-detail");
  intent.remove();
  intent.removeAttribute("dir");
  intent.className = "home-approval-intent";
  intent.replaceChildren(isolatedText(documentRoot, intent.textContent));
  tool.replaceChildren(isolatedText(documentRoot, tool.textContent));
  const label = documentRoot.createElement("span");
  label.className = "home-approval-label";
  label.innerHTML = dashboardIcon("shield");
  const caption = documentRoot.createElement("span");
  caption.textContent = "Approval required";
  label.appendChild(caption);
  const origin = documentRoot.createElement("div");
  origin.className = "home-approval-origin";
  origin.append(tool, conversation);
  header.replaceChildren(label, intent, origin);

  // Use the live controls in keyboard order, with the primary action last.
  const actions = card.querySelector(".tool-approval-actions");
  const [approve, reject, withMessage] = actions.children;
  actions.replaceChildren(withMessage, reject, approve);
  const evidence = card.querySelector(".conversation-tool-panels");
  if (!evidence) {
    // The missing-input notice is already the entire contents of the section.
    const notice = details.querySelector(".approval-message-detail");
    notice.remove();
    notice.textContent = "Input details not recorded";
    origin.appendChild(notice);
    details.remove();
    return;
  }
  evidence.remove();
  details.appendChild(evidence);
}

function createHomeApproval(view, approval, title) {
  const { root, documentRoot } = view;
  const section = documentRoot.createElement("section");
  section.className = "home-approval";
  const conversation = documentRoot.createElement("button");
  conversation.type = "button";
  conversation.className = "home-text-button home-approval-conversation";
  conversation.dataset.dashboardAction = "conversation";
  conversation.dataset.sessionId = approval.sessionId;
  conversation.dataset.requestId = approval.requestId;
  conversation.appendChild(isolatedText(documentRoot, title));
  const event = {
    ...approval.event,
    summary: formatEventDetail(approval.event),
    toolActivity: projectToolActivityEvent(approval.event),
  };
  const card = createToolApprovalCard({
    event,
    submitted: approval.submitted === true,
    rejectionDraft: approval.rejectionDraft,
    documentRoot,
    onDecision: (_approvalId, approved, reason) => {
      // A detached control must never submit a different page's action.
      if (approval.submitted || root.hidden || !root.contains(section)) return;
      if (reason === undefined) return view.onDecision(approval, approved);
      return view.onDecision(approval, approved, reason);
    },
  });
  groupApprovalContext(card, conversation, documentRoot);
  section.appendChild(card);
  return section;
}

function pageButton(view, label, step) {
  const button = view.documentRoot.createElement("button");
  button.type = "button";
  button.className = "home-approval-page";
  button.setAttribute("aria-label", label);
  button.title = label;
  button.textContent = step < 0 ? "‹" : "›";
  button.addEventListener("click", () => {
    if (button.disabled || !view.root.contains(button)) return;
    view.index += step;
    showSelection(view);
    view.onSelectionChange?.();
    if (button.disabled) view.position.focus?.({ preventScroll: true });
  });
  return button;
}

function createApprovalView(root, documentRoot) {
  const view = { root, documentRoot, index: 0, cards: new Map() };
  const header = documentRoot.createElement("header");
  header.className = "home-panel-header";
  const title = documentRoot.createElement("h2");
  const icon = documentRoot.createElement("span");
  icon.innerHTML = dashboardIcon("shield");
  title.textContent = "Waiting for approval";
  title.appendChild(icon);
  const pager = documentRoot.createElement("div");
  pager.className = "home-approval-pages";
  const previous = pageButton(view, "Previous approval", -1);
  const next = pageButton(view, "Next approval", 1);
  const position = documentRoot.createElement("span");
  position.tabIndex = -1;
  position.setAttribute("aria-live", "polite");
  position.setAttribute("aria-atomic", "true");
  pager.append(previous, position, next);
  header.append(title, pager);
  const feedback = documentRoot.createElement("p");
  feedback.className = "home-panel-state";
  feedback.setAttribute("role", "alert");
  root.replaceChildren(header, feedback);
  Object.assign(view, { header, pager, previous, position, next, feedback });
  views.set(root, view);
  return view;
}

// Build only the visited pages. Keep native disclosures, editor selections
// and command scroll positions while their exact request remains pending.
function selectedCard(view, approval) {
  const key = approvalKey(approval);
  const title = approvalConversationTitle(approval, view.sessions);
  const { rejectionDraft, ...content } = approval;
  const signature = JSON.stringify([content, title]);
  const cached = view.cards.get(key);
  if (cached?.signature === signature && cached.draft === rejectionDraft)
    return cached;
  const node = createHomeApproval(view, approval, title);
  const card = { key, node, signature, draft: rejectionDraft, scrollTop: 0 };
  view.cards.set(key, card);
  return card;
}

function showSelection(view) {
  const { index, approvals, root, position } = view;
  const count = approvals.length;
  view.header.hidden = count === 1;
  view.pager.hidden = count < 2;
  view.previous.disabled = index === 0;
  view.next.disabled = index >= count - 1;
  const label = count > 1 ? `${index + 1} of ${count}` : "";
  if (position.textContent !== label) position.textContent = label;

  const selected = approvals[index];
  const card = selected ? selectedCard(view, selected) : null;
  if (card === view.current) return;
  const restoreFocus = captureApprovalRejectionFocus(root, view.documentRoot);
  const scroller = root.parentElement;
  if (view.current) {
    view.current.scrollTop = scroller?.scrollTop ?? 0;
    if (card?.key === view.current.key) card.scrollTop = view.current.scrollTop;
    view.current.node.remove();
  }
  view.current = card;
  if (!card) return;
  root.appendChild(card.node);
  if (scroller) scroller.scrollTop = card.scrollTop;
  restoreFocus();
}

function feedbackText(snapshot) {
  if (snapshot.supportsToolApprovals === false)
    return "Home approvals are unavailable with this connection. Open the conversation to review pending actions.";
  const messages = [];
  if (snapshot.approvalDecisionError) {
    // The failed action may have left the queue before the list refreshed.
    messages.push("Previous approval decision failed. " + snapshot.approvalDecisionError);
  }
  if (snapshot.approvalsError)
    messages.push(
      "Approvals could not be refreshed. " + snapshot.approvalsError,
    );
  return messages.join(" ");
}

export function renderDashboardApprovals({
  root,
  snapshot,
  onDecision,
  onSelectionChange,
  documentRoot = document,
}) {
  root.hidden = !hasDashboardApprovalContent(snapshot);
  if (root.hidden) {
    root.replaceChildren();
    views.delete(root);
    return;
  }
  let view = views.get(root);
  if (!view || view.header !== root.firstChild)
    view = createApprovalView(root, documentRoot);
  view.sessions = snapshot.sessions;
  view.onDecision = onDecision;
  view.onSelectionChange = onSelectionChange;
  view.approvals =
    snapshot.supportsToolApprovals === false ? [] : snapshot.approvals || [];
  root.setAttribute("aria-busy", String(Boolean(snapshot.loadingApprovals)));
  const message = feedbackText(snapshot);
  if (view.feedback.textContent !== message)
    view.feedback.textContent = message;
  view.feedback.hidden = !message;

  // Keep the current action through insertions and reordering. If resolved,
  // show its successor at the old position or the last remaining action.
  const keys = view.approvals.map(approvalKey);
  const pending = new Set(keys);
  for (const key of view.cards.keys()) {
    if (!pending.has(key)) view.cards.delete(key);
  }
  const retained = keys.indexOf(view.current?.key);
  view.index =
    retained >= 0
      ? retained
      : Math.max(0, Math.min(view.index, keys.length - 1));
  showSelection(view);
}
