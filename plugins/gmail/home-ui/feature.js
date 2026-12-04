import { accountChangeChannel, createAccountPreview, lostAccountAccess } from "./account-preview.js";
import { createGmailTransport } from "./transport.js";
import { createGmailWizard } from "./wizard.js";
import { renderGmailTile } from "./tile.js";

function emptyInbox() {
  return { available: false, connected: false, identity: "", setupUrl: "", messages: [], opened: [], listOpen: false,
    selected: null, message: null, reading: false, busy: false, partial: false, truncated: false, omissions: null, error: "" };
}

export function mountHome({ overview, getApiBase, api }) {
  const doc = overview.ownerDocument;
  api ??= createGmailTransport(getApiBase, doc.defaultView.location);
  const stylesheet = doc.createElement("link");
  stylesheet.rel = "stylesheet";
  stylesheet.href = "/plugin-home/gmail/home.css";
  (doc.head || doc.body).append(stylesheet);
  const panel = doc.createElement("section");
  panel.hidden = true;
  panel.className = "home-panel gmail-home-tile";
  panel.setAttribute("aria-label", "Gmail");
  overview.append(panel);
  let shown, readRequest, painted;
  const wizard = createGmailWizard({ doc, api, onConnected: () => preview.connected() });
  const preview = createAccountPreview({ api, wizard, empty: emptyInbox, load: api.inbox, display,
    clearDetail(state) { clearMessage(state); state.listOpen = false; },
    channel: accountChangeChannel(doc, "gmail"),
    apply(state, data) {
      state.inboxReview = data.approval;
      state.messages = Array.isArray(data.messages) ? data.messages : [];
      if (Array.isArray(data.messages)) {
        const unread = new Set(data.messages.filter(message => message.unread).map(message => message.id));
        state.opened = state.opened.filter(id => unread.has(id));
      }
      state.partial = data.partial === true;
      state.truncated = data.truncated === true;
      state.omissions = data.omissions || null;
    } });
  const actions = { connect: () => shown && wizard.open(shown.setupUrl), disconnect: preview.disconnect,
    refresh: preview.retry, read, back, openList, recheck: () => shown?.selected ? read(shown.selected) : preview.recheck() };

  function focusControl(key) {
    if (!key || panel.hidden) return;
    const control = [...panel.querySelectorAll("button, a")].find(item => item.dataset.gmailControl === key);
    control?.focus({ preventScroll: true });
    return Boolean(control);
  }

  function display(state) {
    shown = state;
    panel.hidden = !state;
    panel.classList.toggle("home-account-expanded", Boolean(state?.listOpen || state?.selected));
    const key = state ? JSON.stringify(state) : "";
    if (painted === key) return;
    painted = key;
    const focused = doc.activeElement;
    const focusKey = panel.contains(focused) ? focused?.dataset?.gmailControl : null;
    if (!state) panel.replaceChildren();
    else renderGmailTile(panel, state, actions);
    focusControl(focusKey);
  }

  function clearMessage(state) {
    readRequest?.abort();
    state.reading = false;
    state.message = null;
    state.detailReview = undefined;
    state.selected = null;
  }

  async function read(message) {
    if (!shown?.identity) return;
    const state = shown;
    clearMessage(state);
    readRequest = new AbortController();
    const { signal } = readRequest;
    state.selected = message;
    state.reading = true;
    state.error = "";
    preview.paint();
    focusControl("back");
    try {
      const result = await api.thread(state.identity, message, signal);
      if (signal.aborted || state !== shown) return;
      state.detailReview = result.message?.approval;
      if (state.detailReview) return;
      if (result.message?.id !== message.id || result.message.threadId !== message.threadId)
        throw new Error("The selected message is no longer available.");
      state.message = result.message;
      if (message.unread && !state.opened.includes(message.id)) state.opened.push(message.id);
    } catch (error) {
      if (signal.aborted || state !== shown) return;
      if (lostAccountAccess(error)) { preview.discardDeniedContent(error); return; }
      state.error = error.message;
    } finally {
      if (!signal.aborted && state === shown) { state.reading = false; preview.paint(); }
    }
  }

  function openList() {
    if (!shown?.connected) return;
    shown.listOpen = true;
    preview.paint();
    focusControl("back");
  }

  function back() {
    if (!shown) return;
    const origin = shown.selected ? "message:" + shown.selected.id : "more";
    if (shown.selected) clearMessage(shown);
    else shown.listOpen = false;
    preview.paint();
    if (!focusControl(origin)) panel.querySelector(".gmail-mail-row")?.focus({ preventScroll: true });
  }

  panel.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (!shown?.listOpen && !shown?.selected) return;
    event.preventDefault();
    back();
  });
  return { update: preview.update };
}
