import { retryTime } from "./account-preview.js";
import { accountCardContent, accountEmptyState } from "./account-card.js";
import { renderAccountState } from "./account-tile-state.js";
import { mailButton, mailElement, renderMailbox, renderMessage } from "./mail-view.js";

const omissionReasons = {
  SPAM: "spam", CONFIDENTIAL: "confidential mail", ENCRYPTED: "encrypted mail",
  SUSPICIOUS_SENDER: "suspicious sender", SUSPICIOUS_CONTENT: "suspicious content",
  PROMPT_INJECTION_SUSPECTED: "suspected prompt injection", DATA_PROTECTION_POLICY: "data protection policy",
};

function omissionNotice(omissions) {
  const count = omissions?.minimumCount;
  if (!Number.isSafeInteger(count) || count < 1) return "";
  const message = `Google withheld at least ${count} ${count === 1 ? "conversation" : "conversations"}.`;
  const reasons = Array.isArray(omissions.reasons) ? omissions.reasons : [];
  const labels = Object.entries(omissionReasons).filter(([code]) => reasons.includes(code)).map(([, label]) => label);
  return labels.length ? message + " Google cited " + new Intl.ListFormat("en").format(labels) + "." : message;
}

function renderReview(content, review, recheck) {
  const doc = content.ownerDocument;
  const request = "Review Gmail request " + review.reference + " with " + review.tool + ".";
  content.append(mailElement(doc, "strong", "Google requests access for " + review.tool),
    mailElement(doc, "p", review.target),
    mailElement(doc, "p", "In ABot chat on your phone or computer, enter “" + request + "”"));
  for (const scope of review.scopes) content.append(mailElement(doc, "p", scope));
  const clipboard = doc.defaultView?.navigator?.clipboard;
  if (clipboard?.writeText) {
    const copy = mailButton(doc, "Copy chat request", "copy", async () => {
      try { await clipboard.writeText(request); copy.textContent = "Copied"; }
      catch { copy.textContent = "Select and copy the request above"; }
    });
    content.append(copy);
  }
  content.append(mailButton(doc, "Check approval", "Check approval", recheck));
}

function renderInbox(content, state, actions) {
  const doc = content.ownerDocument;
  const notice = omissionNotice(state.omissions);
  if (!state.messages.length) {
    if (state.error) return;
    let title = "No recent messages.";
    if (state.busy) title = "Loading recent mail…";
    if (notice || state.partial) title = "No messages to display";
    renderAccountState(content, { title, detail: notice || (state.partial ? "Google may omit some messages." : "") });
    return;
  }
  const coverage = [];
  if (notice) coverage.push(notice);
  else if (state.partial) coverage.push("Google may omit some messages.");
  if (state.truncated) coverage.push("Open Gmail for more messages.");
  renderMailbox(content, state, actions, coverage.join(" "));
}

export function renderGmailTile(panel, state, actions) {
  const doc = panel.ownerDocument;
  const content = accountCardContent(panel, { service: "Gmail", identity: state.identity,
    url: "https://mail.google.com/", disconnect: actions.disconnect }, "gmail-tile-content");
  if (state.listOpen || state.selected) {
    const back = mailButton(doc, state.selected && state.listOpen ? "← Back to inbox" : "← Back to overview", "back", actions.back);
    back.dataset.gmailBack = "";
    content.append(back);
  }
  if (state.error) {
    const error = mailElement(doc, "p", state.error, "gmail-notice");
    error.setAttribute("role", "alert");
    content.append(error, state.retryAt ? mailElement(doc, "small", retryTime(state.retryAt))
      : mailButton(doc, "Try again", "retry", state.selected ? actions.recheck : actions.refresh));
  }
  if (!state.connected) {
    if (!state.error) content.append(accountEmptyState(doc, { title: "No inbox connected", detail: "Read-only access to your inbox.",
      label: "Connect Gmail", connect: actions.connect }));
    return;
  }
  if (state.selected) {
    if (state.detailReview) renderReview(content, state.detailReview, actions.recheck);
    else renderMessage(content, state);
    return;
  }
  if (state.inboxReview) {
    if (state.listOpen) renderReview(content, state.inboxReview, actions.recheck);
    else content.append(mailElement(doc, "strong", "Gmail access requested"),
      mailButton(doc, "View request", "more", actions.openList));
    return;
  }
  renderInbox(content, state, actions);
}
