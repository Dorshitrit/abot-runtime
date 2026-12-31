// The two independent desktop connections share their Home controls.
const headerIdentities = new WeakMap();
const externalLink = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M13 5h6v6m0-6-9 9"/><path d="M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4"/></svg>';

function button(doc, text, className) {
  const item = doc.createElement("button");
  item.type = "button";
  item.className = className;
  item.textContent = text;
  return item;
}

function connectionOptions(doc, service, disconnect) {
  const details = doc.createElement("details");
  details.className = "home-account-options";
  const toggle = doc.createElement("summary");
  toggle.className = "home-account-icon-action";
  toggle.textContent = "⋯";
  toggle.title = service + " options";
  toggle.setAttribute("aria-label", toggle.title);
  const menu = doc.createElement("div");
  menu.className = "home-account-menu";
  const start = button(doc, "Disconnect account…", "home-account-menu-action");
  const confirmation = doc.createElement("div");
  confirmation.className = "home-account-confirm";
  const question = doc.createElement("strong");
  question.textContent = "Disconnect " + service + "?";
  const cancel = button(doc, "Cancel", "home-account-cancel");
  const confirm = button(doc, "Disconnect", "home-account-danger");
  confirmation.append(question, cancel, confirm);
  confirmation.hidden = true;
  function reset() {
    start.hidden = false;
    confirmation.hidden = true;
  }
  function close() {
    details.open = false;
    reset();
  }
  start.addEventListener("click", () => {
    confirmation.hidden = false;
    cancel.focus();
    start.hidden = true;
  });
  cancel.addEventListener("click", () => { close(); toggle.focus(); });
  confirm.addEventListener("click", () => {
    if (!details.open || confirmation.hidden || !details.isConnected) return;
    close();
    toggle.focus();
    disconnect();
  });
  details.addEventListener("toggle", () => { if (!details.open) reset(); });
  details.addEventListener("focusout", event => {
    if (!details.contains(event.relatedTarget)) close();
  });
  details.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !details.open) return;
    event.preventDefault();
    event.stopPropagation();
    close();
    toggle.focus();
  });
  menu.append(start, confirmation);
  details.append(toggle, menu);
  return details;
}

export function accountCardHeader(doc, { service, connected, url, disconnect }) {
  const header = doc.createElement("header");
  header.className = "home-account-header";
  const icon = doc.createElement("span");
  icon.className = "home-account-service-icon";
  icon.setAttribute("aria-hidden", "true");
  const heading = doc.createElement("h2");
  heading.textContent = service;
  header.append(icon, heading);
  if (!connected) return header;

  const open = doc.createElement("a");
  open.className = "home-account-icon-action home-account-provider";
  open.setAttribute("href", url);
  open.setAttribute("target", "_blank");
  open.setAttribute("rel", "noopener noreferrer");
  open.title = "Open " + service;
  open.setAttribute("aria-label", open.title);
  open.innerHTML = externalLink;
  header.append(open, connectionOptions(doc, service, disconnect));
  return header;
}

// Keep live controls attached during same-account data updates. A hidden or
// replaced account gets a fresh header with its menu and confirmation closed.
export function accountCardContent(panel, { identity, service, url, disconnect }, className) {
  const currentHeader = panel.firstChild;
  if (currentHeader && headerIdentities.get(currentHeader) === identity && currentHeader.nextSibling) {
    const content = currentHeader.nextSibling;
    content.replaceChildren();
    return content;
  }
  const doc = panel.ownerDocument;
  const header = accountCardHeader(doc, { service, connected: Boolean(identity), url, disconnect });
  const content = doc.createElement("div");
  content.className = className;
  headerIdentities.set(header, identity);
  panel.replaceChildren(header, content);
  return content;
}

export function accountEmptyState(doc, { title, detail, label, connect }) {
  const content = doc.createElement("div");
  content.className = "home-account-empty";
  const heading = doc.createElement("h3");
  heading.className = "sr-only";
  heading.textContent = title;
  const help = doc.createElement("p");
  help.className = "home-account-detail";
  help.textContent = detail;
  const action = button(doc, "Connect", "home-account-connect");
  action.setAttribute("aria-label", label);
  action.addEventListener("click", connect);
  content.append(heading, help, action);
  return content;
}
