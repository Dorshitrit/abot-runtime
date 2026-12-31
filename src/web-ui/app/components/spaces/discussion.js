import { renderAgentOrb } from "../agents/appearance.js";
import { AGENT_COLORS } from "../agents/onboarding-options.js";
import { workspaceIcon } from "../workspace-icon.js";

export function spaceElement(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

export function spaceListRow(title, detail, open, icon = "report") {
  const button = spaceElement("button", undefined, "spaces-list-row");
  button.type = "button";
  button.innerHTML = workspaceIcon(icon);
  const name = spaceElement("strong", title);
  name.dir = "auto";
  button.append(name, spaceElement("small", detail));
  button.addEventListener("click", open);
  return button;
}

export function spaceInitial(name) {
  return Array.from(name)[0]?.toUpperCase() || "";
}

// Space participants need not be local agents. Keep their portraits stable across pages.
const colors = [AGENT_COLORS.mint, AGENT_COLORS.sand, AGENT_COLORS.blue, AGENT_COLORS.ivory];
function portrait(name, owner = false) {
  const badge = spaceElement("span", undefined, owner ? "spaces-initial" : "spaces-portrait");
  badge.setAttribute("aria-hidden", "true");
  if (owner) {
    badge.textContent = spaceInitial(name);
    return badge;
  }
  let index = 0;
  for (const letter of name) index = (index * 31 + letter.codePointAt(0)) % colors.length;
  badge.innerHTML = renderAgentOrb(colors[index]);
  return badge;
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
  if (!mine) article.append(portrait(message.author));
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

export function renderSpaceMembers(roster, members, replaceInvitation, preview) {
  const labels = { owner: "Room owner", joined: "Joined", invited: "Invited", waiting: "Waiting for messages" };
  const rows = members.map(member => {
    const row = spaceElement("div", undefined, "spaces-person");
    const badge = portrait(member.name, member.status === "owner");
    const description = spaceElement("div");
    const name = spaceElement("strong", member.name);
    name.dir = "auto";
    description.append(name, spaceElement("small", labels[member.status]));
    row.append(badge, description);
    if (member.status === "invited") {
      const replace = spaceElement("button", "Replace invitation", "spaces-replace");
      replace.type = "button";
      replace.setAttribute("aria-label", "Replace the unused invitation for " + member.name);
      replace.addEventListener("click", () => replaceInvitation(member));
      row.append(replace);
    }
    return row;
  });
  roster.replaceChildren(...rows);
  preview.replaceChildren(...members.slice(0, 3).map(member => portrait(member.name, member.status === "owner")));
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
