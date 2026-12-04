export function mailElement(doc, tag, text, className) {
  const element = doc.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function mailButton(doc, label, key, click, className = "home-text-button") {
  const button = mailElement(doc, "button", label, className);
  button.type = "button";
  button.dataset.gmailControl = key;
  button.addEventListener("click", click);
  return button;
}

function dateLabel(value, detailed = false) {
  if (!value) return "";
  const date = new Date(typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value);
  if (!Number.isFinite(date.getTime())) return "";
  if (detailed) return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (date.toLocaleDateString() === new Date().toLocaleDateString()) {
    return date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  }
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function text(doc, tag, value, className) {
  const element = mailElement(doc, tag, value, className);
  element.dir = "auto";
  return element;
}

function senderInitial(sender) {
  const name = (sender || "").split("<")[0].trim().replace(/^"|"$/g, "");
  const words = name.split(/\s+/u);
  return [words[0], ...(words.length > 1 ? [words.at(-1)] : [])]
    .map(word => Array.from(word || "")[0]).join("").toLocaleUpperCase() || "@";
}

function unreadHere(message, state) {
  return message.unread === true && !state.opened.includes(message.id);
}

function messageRow(doc, message, state, read) {
  const subject = message.subject || "(No subject)";
  const sender = message.sender || "Unknown sender";
  const row = mailButton(doc, "", "message:" + message.id, () => read(message), "gmail-mail-row");
  const avatar = text(doc, "span", senderInitial(sender), "gmail-avatar");
  avatar.setAttribute("aria-hidden", "true");
  const copy = mailElement(doc, "span", undefined, "gmail-row-copy");
  copy.append(text(doc, "strong", subject), text(doc, "small", sender));
  const end = mailElement(doc, "span", undefined, "gmail-row-meta");
  end.append(mailElement(doc, "time", dateLabel(message.date)));
  if (unreadHere(message, state)) {
    row.classList.add("gmail-unread");
    const dot = mailElement(doc, "span", undefined, "gmail-unread-dot");
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", "Unread");
    end.append(dot);
  }
  row.append(avatar, copy, end);
  return row;
}

export function renderMailbox(content, state, actions, coverage) {
  const doc = content.ownerDocument;
  const heading = mailElement(doc, "div", undefined, "gmail-list-heading");
  heading.append(mailElement(doc, "h3", state.listOpen ? "Recent inbox messages" : "Recent messages"));
  const count = state.messages.filter(message => unreadHere(message, state)).length;
  if (count) {
    const badge = mailElement(doc, "span", count + " unread", "gmail-unread-count");
    badge.title = "Unread among the loaded messages that you haven’t opened in ABot.";
    heading.append(badge);
  }
  content.append(heading);
  const rows = state.listOpen ? state.messages : state.messages.slice(0, 4);
  for (const message of rows) content.append(messageRow(doc, message, state, actions.read));
  if (coverage) content.append(mailElement(doc, "small", coverage, "gmail-notice"));
  if (!state.listOpen && state.messages.length > rows.length) {
    content.append(mailButton(doc, "View " + state.messages.length + " recent messages", "more", actions.openList, "gmail-list-action"));
  }
}

export function renderMessage(content, state) {
  const doc = content.ownerDocument;
  if (!state.message) {
    if (state.reading) content.append(mailElement(doc, "p", "Opening message…"));
    return;
  }
  const message = state.message;
  const article = mailElement(doc, "article", undefined, "gmail-letter");
  const sender = text(doc, "span", message.sender || "Unknown sender");
  const byline = mailElement(doc, "div", undefined, "gmail-letter-byline");
  byline.append(sender, mailElement(doc, "time", dateLabel(message.date, true)));
  article.append(text(doc, "h3", message.subject || "(No subject)"), byline,
    text(doc, "p", message.body || "No plain text is available.", "gmail-message-body"));
  if (message.truncated) article.append(mailElement(doc, "small", "Showing a shortened message."));
  content.append(article);
}
