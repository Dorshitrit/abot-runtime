import { createFileMutationForm } from "./conversation-file-mutation.js";
const operations = {created: "Created", modified: "Modified", deleted: "Deleted"};
const states = {pending: "Pending project change", temporary: "Session file", applied: "Saved", "patch-only": "Available for download", unavailable: "Unavailable"};
let nextDetailsId = 0;

function groupConversationFiles(direct, files) {
  const folders = new Map();
  function add(path, source, rootLabel, entry) {
    const slash = path.lastIndexOf("/");
    const directory = path.slice(0, slash + 1);
    const key = JSON.stringify([source, directory]);
    if (!folders.has(key)) folders.set(key, {label: directory || rootLabel, entries: []});
    folders.get(key).entries.push({...entry, path, name: path.slice(slash + 1)});
  }
  for (const file of direct) {
    const output = file.reference.output;
    add(output.logicalPath, output.rootId, "Working folder", {file, direct: true});
  }
  for (const file of files) {
    const temporary = file.state === "temporary";
    const rootLabel = temporary ? "Session files" : "Project folder";
    add(file.path, rootLabel, rootLabel, {file, direct: false});
  }
  return [...folders.values()];
}

function folderLabel(element, value) {
  const label = element("span", "answer-files-folder-name");
  label.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M3 7V5h6l2 2h10v13H3Z"/></svg>';
  label.appendChild(element("bdi", "", value));
  label.title = value;
  return label;
}

function downloadIcon(button, path) {
  button.classList.add("answer-file-download");
  button.title = "Download " + path;
  button.setAttribute("aria-label", button.title);
  button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 16v4h16v-4"/></svg>';
  return button;
}

/** Summaries and URLs originate in scoped runtime receipts. File text is always displayed as text. */
export function renderConversationFilesCard({ root, documentRoot: doc, direct, files, preview, error, notice, recovery,
  busy, discard, openDirect, showPreview, download, refresh, confirmDiscard, beginMutation }) {
  function element(tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
  }
  function control(label, run, disabled = false) {
    const button = element("button", "answer-file-action", label);
    button.type = "button";
    button.disabled = disabled;
    button.addEventListener("click", () => run(button));
    return button;
  }
  function writeForm(file, removing) {
    return createFileMutationForm({ documentRoot: doc,
      url: removing ? file.discardUrl : file.applyUrl, token: removing ? file.discardToken : file.applyToken,
      label: removing ? "Discard changes" : file.rename ? "Apply rename" : "Apply to project", className: "answer-file-action",
      begin: () => beginMutation(file, removing ? "discard" : "apply") });
  }
  function revealForm(file, direct = false) {
    const copyLabels = {"Show in Finder":"Show copy in Finder", "Show in File Explorer":"Show copy in File Explorer",
      "Open containing folder":"Open temporary folder"};
    const copy = file.state === "temporary";
    const label = copy ? copyLabels[file.revealLabel] || file.revealLabel : file.revealLabel;
    const form = createFileMutationForm({ documentRoot: doc, url: file.revealUrl, token: file.revealToken,
      label, className: "answer-file-action", field: direct ? "shell" : "confirmation",
      begin: () => beginMutation(file, "reveal") });
    if (copy) form.title = "Show a temporary copy of this file on this computer.";
    return form;
  }
  function pathControl(entry) {
    const {name, path, file} = entry;
    if (!entry.direct && !file.previewUrl) return element("bdi", "answer-file-path", name);
    const open = Boolean(file.previewUrl && preview?.url === file.previewUrl);
    const button = entry.direct
      ? control(name, opener => openDirect(file.reference, opener))
      : control(name, () => showPreview(file, open), busy);
    button.className = "answer-file-path";
    button.dir = "auto";
    if (entry.direct) {
      button.title = "Open " + path;
      button.dataset.requestId = file.reference.requestId;
      button.dataset.executionId = file.reference.executionId;
    } else {
      button.title = (open ? "Close preview of " : "Preview ") + path;
      button.setAttribute("aria-expanded", String(open));
    }
    button.setAttribute("aria-label", button.title);
    return button;
  }
  function addDirectActions(file, actions) {
    const {url, reference} = file;
    if (url) {
      const link = element("a", "answer-file-action");
      link.href = url; link.download = "";
      actions.appendChild(downloadIcon(link, reference.output.logicalPath));
    }
  }
  function canReveal(file) {
    return !recovery && !busy && file.revealUrl && file.revealToken && file.revealLabel;
  }
  const proposals = new Map();
  function addSandboxActions(file, item, actions) {
    if (file.downloadUrl) actions.appendChild(downloadIcon(control("Download", () => download(file, false), busy), file.path));
    if (file.state === "temporary" && canReveal(file)) actions.appendChild(revealForm(file));
    const patchOnly = file.state === "patch-only";
    if (file.patchUrl && patchOnly) {
      const button = control("Download patch", () => download(file, true), busy);
      button.title = "Download the Git patch for this proposal";
      actions.appendChild(button);
    }
    if (file.state === "pending" && file.applyUrl && file.applyToken && !busy) actions.appendChild(writeForm(file, false));
    const group = file.discardUrl || file.patchUrl;
    if (group) {
      const proposal = proposals.get(group) || {file, count:0, secondaryPatch:false};
      proposal.count++;
      if (file.patchUrl && !patchOnly) proposal.secondaryPatch = true;
      proposals.set(group, proposal);
    }
    if (preview && preview.url === file.previewUrl) {
      const contents = element("div", "answer-file-preview");
      if (preview.loading) contents.textContent = "Loading preview…";
      else if (preview.before != null && preview.before !== preview.content) {
        contents.append(element("strong", "", "Before"), element("pre", "", preview.before),
          element("strong", "", "After"), element("pre", "", preview.content));
      } else contents.appendChild(element("pre", "", preview.content));
      item.appendChild(contents);
    }
  }
  function renderFolder(folder) {
    const group = element("section", "answer-file-group");
    const header = element("div", "answer-file-group-header");
    header.appendChild(folderLabel(element, folder.label));
    const original = folder.entries.find(({file, direct}) => (direct || file.state === "applied") && canReveal(file));
    if (original) {
      const form = revealForm(original.file, original.direct);
      form.className = "answer-file-reveal";
      header.appendChild(form);
    }
    const list = element("ul", "answer-file-list");
    for (const entry of folder.entries) {
      const {file} = entry;
      const item = element("li", "answer-file-row");
      const copy = element("div", "answer-file-copy");
      copy.appendChild(pathControl(entry));
      if (!entry.direct && (file.state !== "applied" || file.operation === "deleted" || file.rename)) {
        const reason = file.state === "patch-only" && typeof file.downloadOnlyReason === "string" && file.downloadOnlyReason;
        const operation = file.rename ? `Rename ${file.rename.from} → ${file.rename.to}` : operations[file.operation];
        const status = file.state === "unavailable" && file.writeOutcomeUnconfirmed === true ? "Save unconfirmed — check the original" : states[file.state];
        const change = element("span", "answer-file-change", [operation, status, reason].filter(Boolean).join(" · "));
        change.dataset.operation = file.operation;
        copy.appendChild(change);
      }
      const actions = element("div", "answer-file-actions");
      item.append(copy, actions);
      if (entry.direct) addDirectActions(file, actions);
      else addSandboxActions(file, item, actions);
      list.appendChild(item);
    }
    group.append(header, list);
    return group;
  }
  const previous = root.querySelector(".answer-files-details");
  const scrollTop = previous?.scrollTop || 0;
  const toggleHadFocus = doc.activeElement?.classList.contains("answer-files-toggle") && root.contains(doc.activeElement);
  root.replaceChildren();
  const total = direct.length + files.length;
  root.hidden = !total && !error && !notice;
  if (root.hidden) return;
  const header = element("div", "answer-files-header");
  header.appendChild(element("h3", "answer-files-title", "Files changed"));
  root.appendChild(header);
  const detailsList = element("div", "answer-files-details");
  if (total) {
    const folders = groupConversationFiles(direct, files);
    header.appendChild(element("span", "answer-files-count", total + (total === 1 ? " file" : " files")));
    if (!recovery) {
      const summary = element("div", "answer-files-summary");
      summary.appendChild(folderLabel(element, folders.length === 1 ? folders[0].label : folders.length + " folders"));
      const samples = [];
      for (const folder of folders) {
        samples.push(...folder.entries.slice(0, 2 - samples.length).map(entry => entry.name));
        if (samples.length === 2) break;
      }
      const sample = element("bdi", "answer-files-sample", samples.join(", "));
      sample.title = sample.textContent;
      summary.appendChild(sample);
      if (samples.length < total) summary.appendChild(element("span", "answer-files-remaining", "+" + (total - samples.length)));
      detailsList.id = previous?.id || "answer-files-" + ++nextDetailsId;
      const toggle = control("", () => setExpanded(detailsList.hidden));
      toggle.className = "answer-files-toggle";
      toggle.setAttribute("aria-controls", detailsList.id);
      function setExpanded(expanded) {
        root.dataset.filesExpanded = String(expanded);
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.textContent = expanded ? "Collapse" : "Expand";
        summary.hidden = expanded;
        detailsList.hidden = !expanded;
      }
      setExpanded(root.dataset.filesExpanded === "true");
      header.appendChild(toggle);
      root.appendChild(summary);
      if (toggleHadFocus) toggle.focus({preventScroll:true});
    }
    for (const folder of folders) detailsList.appendChild(renderFolder(folder));
    root.appendChild(detailsList);
  }
  const secondary = [...proposals.values()].filter(({file, secondaryPatch}) =>
    secondaryPatch || (file.discardUrl && file.discardToken));
  if (secondary.length) {
    const details = element("details", "answer-file-more");
    details.open = Boolean(discard);
    details.appendChild(element("summary", "", "More actions"));
    for (const {file, count, secondaryPatch} of secondary) {
      const block = element("div", "answer-file-discard");
      const target = count === 1 ? file.path : count + " files";
      if (secondary.length > 1) block.appendChild(element("bdi", "", target));
      if (secondaryPatch) block.appendChild(control("Download patch", () => download(file, true), busy));
      if (file.discardUrl && file.discardToken) {
        if (file.discardUrl === discard) {
          const warning = file.state === "temporary" ? "Discard all temporary session files in this snapshot?"
            : "Discard the stored proposal for " + target + "? Files already applied stay on disk.";
          block.append(element("span", "", warning), writeForm(file, true), control("Cancel", () => confirmDiscard(null), busy));
        } else block.appendChild(control("Discard proposal", () => confirmDiscard(file.discardUrl), busy));
      }
      details.appendChild(block);
    }
    detailsList.appendChild(details);
  }
  detailsList.scrollTop = scrollTop;
  if (error || notice) {
    const status = element("div", "answer-file-notice", error || notice);
    status.setAttribute("role", "status");
    if (recovery) {
      const browser = doc.defaultView;
      if (browser?.chrome?.webview) {
        // WebView2 opens same-origin links in its current window, which owns the unsent draft.
        const address = element("input", "answer-file-address");
        address.readOnly = true;
        address.setAttribute("aria-label", "Conversation address");
        address.value = new URL(recovery, browser.location.href).href;
        address.addEventListener("focus", () => address.select());
        status.append(element("span", "", "Copy this address into your browser to keep your draft."), address);
      } else {
        const link = element("a", "answer-file-action", "Reopen conversation in a new tab");
        link.href = recovery;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        status.appendChild(link);
        if (/Windows/i.test(browser?.navigator?.userAgent || ""))
          status.appendChild(element("span", "", "In the Windows app, copy the link address into your browser to keep your draft."));
      }
    } else if (error) status.appendChild(control("Refresh files", refresh, busy));
    root.appendChild(status);
  }
}
