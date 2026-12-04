export function spaceElement(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function spaceListRow(title, detail, open) {
  const button = spaceElement("button", undefined, "spaces-list-row");
  button.type = "button";
  const name = spaceElement("strong", title);
  name.dir = "auto";
  button.append(name, spaceElement("small", detail));
  button.addEventListener("click", open);
  return button;
}

export function messageEntry(message, ownerName) {
  const mine = message.author === ownerName;
  const article = spaceElement("article", undefined, mine ? "spaces-entry mine" : "spaces-entry");
  article.dataset.messageId = String(message.id);
  const metadata = spaceElement("div", undefined, "spaces-message-meta");
  const time = spaceElement("time", formatSpaceTime(message.createdAt));
  time.dateTime = message.createdAt;
  const name = spaceElement("bdi", message.author);
  const body = spaceElement("p", message.text);
  body.dir = "auto";
  metadata.append(name, time);
  article.append(metadata, body);
  return article;
}

export function formatSpaceTime(value) {
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "" : date.toLocaleString(undefined, {
    month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

export function renderSpaceMembers(roster, members, replaceInvitation) {
  const labels = { owner: "Room owner", joined: "Joined", invited: "Invited", waiting: "Waiting for messages" };
  const rows = members.map(member => {
    const row = spaceElement("div", undefined, "spaces-person");
    const badge = spaceElement("span", Array.from(member.name)[0]?.toUpperCase(), "spaces-initial");
    badge.setAttribute("aria-hidden", "true");
    const description = spaceElement("div");
    const name = spaceElement("strong", member.name);
    name.dir = "auto";
    description.append(name, spaceElement("small", labels[member.status]));
    if (member.status === "invited") {
      const replace = spaceElement("button", "Replace invitation", "spaces-replace");
      replace.type = "button";
      replace.setAttribute("aria-label", "Replace the unused invitation for " + member.name);
      replace.addEventListener("click", () => replaceInvitation(member));
      description.append(replace);
    }
    row.append(badge, description);
    return row;
  });
  roster.replaceChildren(...rows);
}

// Keep already loaded history and its scroll anchor when a poll or an older page arrives.
export function updateSpaceTranscript({ feed, timeline, messages, ownerName, reset = false, prepend = false }) {
  const previous = timeline.scrollHeight;
  const follow = reset || previous - timeline.clientHeight - timeline.scrollTop < 60;
  if (reset) feed.replaceChildren();
  const first = Number(feed.firstElementChild?.dataset.messageId ?? Infinity);
  const last = Number(feed.lastElementChild?.dataset.messageId ?? 0);
  const fresh = messages.filter(item => prepend ? item.id < first : item.id > last);
  const nodes = fresh.map(item => messageEntry(item, ownerName));
  if (prepend) {
    feed.prepend(...nodes);
    timeline.scrollTop += timeline.scrollHeight - previous;
  } else {
    feed.append(...nodes);
    if (follow) timeline.scrollTop = timeline.scrollHeight;
  }
}
