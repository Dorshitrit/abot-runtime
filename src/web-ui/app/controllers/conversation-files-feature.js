import { isApprovalPresentation } from "../lib/request-lifecycle-view.js";
import { isUserInteractionMessage } from "../lib/user-interaction-event.js";
import { conversationFileEvidence } from "../lib/conversation-files-evidence.js";
import { renderConversationFilesCard } from "../components/conversation-files-card.js";
import { workspaceRouteUrl } from "../lib/workspace-route.js";

function isSettledAssistantMessage(message) {
  return message.role === "assistant" && Boolean(message.requestId && message.text?.trim()) &&
    !message.streaming && !isApprovalPresentation(message) && !isUserInteractionMessage(message);
}

function saveDownload(blob, filename, doc) {
  const url = URL.createObjectURL(blob);
  const link = doc.createElement("a");
  link.href = url;
  link.download = filename;
  try { doc.body.appendChild(link); link.click(); }
  finally { link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
}

export function createConversationFilesFeature({ client, getScope, filePreview, documentRoot,
  recoveryUrl = ({environmentId, sessionId}) => workspaceRouteUrl({workspace:"chat", environment:environmentId, session:sessionId}) }) {
  if (!client?.supportsConversationFiles) return;
  const entries = new Map();
  let scopeKey, active = true;
  function cardState(root, scope) {
    return {root, scope, direct:[], files:[], revision:0, abort:new AbortController(), busy:false};
  }
  function dispose(entry) {
    entry.abort.abort();
    entry.root.remove();
    entries.delete(entry.scope.requestId);
  }
  function reset() {
    for (const entry of entries.values()) dispose(entry);
    scopeKey = undefined;
  }
  function current(entry) {
    const now = getScope();
    return active && entries.get(entry.scope.requestId) === entry && !entry.abort.signal.aborted &&
      now.environmentId === entry.scope.environmentId && now.sessionId === entry.scope.sessionId;
  }
  function paint(entry) {
    if (!current(entry)) return;
    renderConversationFilesCard({ root: entry.root, documentRoot, direct: entry.direct, files: entry.files,
      preview: entry.preview, error: entry.error, notice: entry.notice, recovery: entry.recovery, busy: entry.busy || entry.mutating, discard: entry.discard,
      openDirect: (reference, button) => { if (current(entry)) void filePreview.open(reference, button); },
      showPreview: (file, close) => { void preview(entry, file, close); },
      download: (file, patch) => { void download(entry, file, patch); },
      confirmDiscard: url => { entry.discard = url; paint(entry); },
      refresh: () => { void list(entry); },
      beginMutation: (file, action) => beginMutation(entry, file, action),
    });
  }
  async function list(entry, notice = "") {
    if (!current(entry)) return;
    const revision = ++entry.revision;
    entry.busy = true; entry.error = ""; entry.recovery = undefined; entry.notice = notice;
    entry.discard = undefined; entry.preview = null;
    paint(entry);
    try {
      const files = await client.listSandboxFiles(entry.scope, entry.abort.signal);
      if (!current(entry) || revision !== entry.revision) return;
      const unique = new Map(files.map(file => [JSON.stringify([file.executionId, file.path]), file]));
      entry.files = [...unique.values()];
    } catch (error) {
      if (!current(entry) || revision !== entry.revision) return;
      failedAction(entry, error, "Could not load files from this sandbox.");
    } finally {
      if (current(entry) && revision === entry.revision) { entry.busy = false; paint(entry); }
    }
  }
  function failedAction(entry, error, message) {
    entry.preview = null; entry.discard = undefined; entry.notice = "";
    const reconnect = error?.code === "sandbox_file_shell_refresh_required";
    entry.error = reconnect ? "Reconnect to ABot to access these files." : message;
    entry.recovery = reconnect ? recoveryUrl(entry.scope) : undefined;
    entry.files = reconnect ? entry.files.map(({path, operation, state}) => ({path, operation, state})) : [];
  }
  async function preview(entry, file, close) {
    if (!current(entry) || entry.busy || entry.mutating || !entry.files.includes(file)) return;
    const revision = entry.revision;
    entry.preview = close ? null : {url:file.previewUrl, loading:true};
    if (close) { paint(entry); return; }
    entry.busy = true; entry.notice = ""; paint(entry);
    try {
      const result = await client.readSandboxFile(entry.scope, file.previewUrl, entry.abort.signal);
      if (current(entry) && entry.revision === revision) entry.preview = {url:file.previewUrl, content:result.content, before:result.before};
    } catch (error) { if (current(entry) && entry.revision === revision) failedAction(entry, error, "Preview unavailable. Refresh to get the latest file actions."); }
    finally { if (current(entry) && entry.revision === revision) { entry.busy = false; paint(entry); } }
  }
  async function download(entry, file, patch) {
    if (!current(entry) || entry.busy || entry.mutating || !entry.files.includes(file)) return;
    const revision = entry.revision;
    entry.busy = true; entry.notice = ""; paint(entry);
    try {
      const blob = await client.downloadSandboxFile(entry.scope, patch ? file.patchUrl : file.downloadUrl, entry.abort.signal);
      if (current(entry) && entry.revision === revision) saveDownload(blob, patch ? "sandbox-changes.patch" : file.path.split("/").at(-1), documentRoot);
    } catch (error) { if (current(entry) && entry.revision === revision) failedAction(entry, error, "Download unavailable. Refresh to get the latest file actions."); }
    finally { if (current(entry) && entry.revision === revision) { entry.busy = false; paint(entry); } }
  }
  function beginMutation(entry, file, action) {
    if (!current(entry) || entry.recovery || entry.busy || entry.mutating || (!entry.files.includes(file) && !entry.direct.includes(file))) return null;
    if (action === "discard" && entry.discard !== file.discardUrl) return null;
    entry.mutating = true;
    // Leave the submitting form attached until the browser has started its navigation.
    queueMicrotask(() => { if (current(entry)) entry.root.setAttribute("aria-busy", "true"); });
    return {signal:entry.abort.signal, settled(ok) {
      if (!current(entry)) return;
      entry.mutating = false;
      entry.root.removeAttribute("aria-busy");
      if (action === "reveal") {
        const message = ok ? "Folder requested." : "The folder could not be opened. Refresh and try again.";
        if (entry.direct.includes(file)) { entry.notice = message; paint(entry); }
        else void list(entry, message);
        return;
      }
      const message = action === "discard" ? "Stored proposal discarded." : file.path + " applied to the project.";
      void list(entry, ok ? message : "Change could not be confirmed. Check the current file status.");
    }};
  }

  function refreshCard(entry) {
    const evidence = entry.evidence;
    const directKey = JSON.stringify(evidence.direct);
    if (entry.directKey !== directKey) {
      entry.directKey = directKey;
      const revealLabel = documentRoot.querySelector?.('meta[name="abot-file-reveal"]')?.content;
      const revealToken = documentRoot.querySelector?.('meta[name="abot-review-shell"]')?.content;
      entry.direct = evidence.direct.map(reference => {
        const input = {...entry.scope, executionId:reference.executionId};
        return { reference, url:client.conversationFileUrl({...input, mode:"download"}), revealLabel, revealToken,
          revealUrl: revealLabel && revealToken && client.conversationFileUrl({...input, mode:"reveal"}) };
      });
      paint(entry);
    }
    const sandboxKey = JSON.stringify(evidence.sandbox);
    if (entry.sandboxKey !== sandboxKey && evidence.sandbox.length && client.listSandboxFiles) {
      entry.sandboxKey = sandboxKey;
      void list(entry);
    }
  }

  function sync(messages, getActivityForMessage) {
    const scope = getScope();
    const nextScope = JSON.stringify([scope.environmentId, scope.sessionId]);
    if (scopeKey !== nextScope) reset();
    scopeKey = nextScope;
    if (!scope.environmentId || !scope.sessionId || !client.supportsConversationFiles()) { reset(); return; }
    const answers = new Map();
    for (const message of messages) {
      if (!isSettledAssistantMessage(message)) continue;
      const {events = []} = getActivityForMessage(message) || {};
      answers.set(message.requestId, {message, events});
    }
    for (const entry of entries.values()) if (!answers.has(entry.scope.requestId)) dispose(entry);
    for (const [requestId, {message, events}] of answers) {
      const evidence = conversationFileEvidence(scope, requestId, events);
      let entry = entries.get(requestId);
      if (!evidence.direct.length && !evidence.sandbox.length) {
        if (entry) dispose(entry);
        continue;
      }
      if (!entry) {
        const root = documentRoot.createElement("section");
        root.className = "answer-files"; root.hidden = true; root.setAttribute("aria-label", "Files changed in this request");
        entry = cardState(root, {environmentId:scope.environmentId, sessionId:scope.sessionId, requestId});
        entries.set(requestId, entry);
      }
      entry.messageId = message.id;
      entry.evidence = evidence;
      if (active) refreshCard(entry);
    }
  }
  return {
    sync, reset,
    nodeFor(message) {
      const entry = entries.get(message.requestId);
      return message.role === "assistant" && entry && entry.messageId === message.id ? entry.root : null;
    },
    setWorkspace(workspace) {
      const entering = workspace === "chat";
      if (active === entering) return;
      active = entering;
      if (active) {
        const {environmentId, sessionId} = getScope();
        if (scopeKey !== JSON.stringify([environmentId, sessionId]) || !client.supportsConversationFiles()) { reset(); return; }
        for (const entry of entries.values()) refreshCard(entry);
        return;
      }
      // Keep only the mounted section and its receipts. Old callbacks belong to
      // the retired entry and cannot act on the card after the user returns.
      for (const entry of entries.values()) {
        entry.abort.abort();
        entry.root.hidden = true;
        entry.root.replaceChildren();
        entry.root.removeAttribute("aria-busy");
        entries.set(entry.scope.requestId, {...cardState(entry.root, entry.scope), messageId:entry.messageId, evidence:entry.evidence});
      }
    },
  };
}
