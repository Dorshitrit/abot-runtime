import { mountSpacesWorkspace } from "./components/spaces/workspace.js";
import { bindViewTabControls } from "./components/view-tabs.js";
import { createSpaceArchive } from "./components/spaces/archive.js";
import { createSpaceSpec } from "./components/spaces/spec.js";
import { createSpaceDialog, showSpaceInvitation } from "./components/spaces/dialog.js";
import { renderSpaceMembers, spaceElement, spaceInitial, updateSpaceTranscript } from "./components/spaces/discussion.js";
import { requestSpace } from "./services/spaces-client.js";
import { readSpaceDraft, spaceRequestId, writeSpaceDraft } from "./services/spaces-drafts.js";

export function createSpacesFeature({ dom, shell, read = requestSpace }) {
  if (!dom.learningWorkspaceButton?.after) return;
  const { button, root, ui } = mountSpacesWorkspace(dom);
  const dialog = createSpaceDialog(root);
  let spaceId = readSpaceDraft("selection");
  let state = null;
  let visible = false;
  let tab = "discussion";
  let pageEpoch = 0;
  let refreshNumber = 0;
  let listNumber = 0;
  let nextPoll = 0;
  let loadingOlder = false;
  let memberFingerprint = "";
  const pendingPosts = new Set();
  const current = () => state?.activeDiscussionId || null;
  const scope = { ui, read, report, currentSpace: () => spaceId, activeDiscussion: current };
  const history = createSpaceArchive(scope);
  const spec = createSpaceSpec({ ...scope, dialog });

  function report(error, source = "action") {
    const output = ui("error");
    output.textContent = error.message || "Could not reach Spaces.";
    output.dataset.source = source;
    output.hidden = false;
  }
  function clearError(source) {
    if (source && ui("error").dataset.source !== source) return;
    ui("error").hidden = true;
    ui("error").textContent = "";
  }
  function queuePoll() {
    clearTimeout(nextPoll);
    if (!visible || document.hidden) return;
    nextPoll = setTimeout(() => spaceId ? refresh() : loadSpaces(), 3000);
  }
  function updateSend() {
    ui("send").disabled = !current() || pendingPosts.has(current()) || !ui("draft").value.trim();
  }
  function selectView(next) {
    tab = next;
    for (const control of root.querySelectorAll("[data-view]")) {
      const selected = control.dataset.view === next;
      control.setAttribute("aria-selected", String(selected));
      control.tabIndex = selected ? 0 : -1;
      ui(control.dataset.view).hidden = !selected;
    }
    clearError();
    history.reset();
    spec.reset();
    if (next === "history" && spaceId) void history.list();
    if (next === "spec" && spaceId) void spec.list();
  }
  function closeParticipants() {
    if (ui("members").open) ui("members").close();
  }
  function resetSelection(id) {
    clearTimeout(nextPoll);
    pageEpoch++;
    spaceId = id;
    state = null;
    memberFingerprint = "";
    loadingOlder = false;
    ui("feed").replaceChildren();
    ui("draft").value = "";
    ui("room").hidden = true;
    ui("actions").hidden = true;
    ui("name").textContent = ui("picker").selectedOptions?.[0]?.textContent || "";
    ui("empty").hidden = false;
    ui("welcome").textContent = "Loading spaces…";
    closeParticipants();
    selectView("discussion");
  }
  function selectSpace(id) {
    writeSpaceDraft(id, "selection");
    if (id !== spaceId) resetSelection(id);
    if (id) return refresh();
    ui("welcome").textContent = "Create a space to start a discussion with your agents.";
    queuePoll();
  }
  function renderState(result, messages) {
    const first = !state;
    const different = first || result.activeDiscussionId !== current();
    const lastMessageId = Number(ui("feed").lastElementChild?.dataset.messageId || 0);
    const hasNewMessages = messages.length && messages[messages.length - 1].id > lastMessageId;
    const ownerName = result.space.ownerName;
    state = result;
    ui("room").hidden = false;
    ui("actions").hidden = false;
    ui("empty").hidden = true;
    ui("name").textContent = result.space.name;
    ui("picker").title = result.space.name;
    ui("topic").textContent = result.discussion?.title || "";
    ui("by").textContent = ownerName;
    ui("initial").textContent = spaceInitial(ownerName);
    ui("ended").hidden = Boolean(current());
    for (const name of ["timeline", "composer", "discussion-head"]) ui(name).hidden = !current();
    const members = JSON.stringify(result.members);
    if (members !== memberFingerprint) {
      renderSpaceMembers(ui("roster"), result.members, replaceInvitation, ui("preview"));
      const count = result.members.length;
      ui("count").textContent = count === 1 ? "1 participant" : count + " participants";
      ui("participants").setAttribute("aria-label", "Participants (" + count + ")");
      memberFingerprint = members;
    }
    if (different) {
      ui("draft").value = current() ? readSpaceDraft("message", spaceId, current())?.text || "" : "";
      loadingOlder = false;
      ui("older").disabled = false;
      ui("older").hidden = !result.hasOlder;
      spec.sync();
      if (!first && tab === "history") history.refreshIndex();
    }
    // Every shared spec edit adds a discussion message. Refresh visible pages and leave editors intact.
    if (tab === "spec" && (different || hasNewMessages)) void spec.list();
    updateSend();
    updateSpaceTranscript({ feed: ui("feed"), timeline: ui("timeline"), messages, ownerName, reset: different });
    ui("quiet").textContent = messages.length || ui("feed").children.length ? "" : "Send the first message.";
  }
  async function refresh() {
    if (!visible || !spaceId) return;
    const selected = spaceId;
    const ticket = ++refreshNumber;
    const epoch = pageEpoch;
    const eligible = () => visible && epoch === pageEpoch && ticket === refreshNumber;
    try {
      const result = await read("state", { spaceId: selected });
      if (!eligible()) return;
      let messages = result.messages;
      let page = result;
      const lastId = Number(ui("feed").lastElementChild?.dataset.messageId || 0);
      // A sleeping tab may have missed several pages. Reach the previous tail before appending.
      while (current() === result.activeDiscussionId && lastId && page.hasOlder && messages[0]?.id > lastId + 1) {
        page = await read("state", { spaceId: selected, discussionId: result.activeDiscussionId, before: messages[0].id });
        if (!eligible()) return;
        messages = page.messages.concat(messages);
      }
      renderState(result, messages);
      clearError("connection");
    } catch (error) {
      if (eligible()) report(error, "connection");
    } finally {
      if (eligible()) queuePoll();
    }
  }
  async function loadSpaces(preferred = spaceId) {
    const ticket = ++listNumber;
    clearTimeout(nextPoll);
    try {
      const { spaces } = await read("list");
      if (!visible || ticket !== listNumber) return;
      const selected = spaces.some(item => item.id === preferred) ? preferred : spaces[0]?.id || null;
      const picker = ui("picker");
      picker.replaceChildren(...spaces.map(space => {
        const option = spaceElement("option", space.name);
        option.value = space.id;
        return option;
      }));
      picker.value = selected || "";
      picker.hidden = !spaces.length;
      await selectSpace(selected);
      clearError("list");
    } catch (error) {
      if (visible && ticket === listNumber) {
        report(error, "list");
        ui("welcome").textContent = "Spaces could not be loaded.";
        queuePoll();
      }
    }
  }
  async function olderMessages() {
    if (loadingOlder || !current()) return;
    const selected = spaceId, discussionId = current(), epoch = pageEpoch;
    const before = Number(ui("feed").firstElementChild?.dataset.messageId);
    loadingOlder = true;
    ui("older").disabled = true;
    try {
      const page = await read("state", { spaceId: selected, discussionId, before });
      if (epoch !== pageEpoch || current() !== discussionId) return;
      updateSpaceTranscript({ feed: ui("feed"), timeline: ui("timeline"), messages: page.messages, ownerName: state.space.ownerName, prepend: true });
      ui("older").hidden = !page.hasOlder;
    } catch (error) {
      if (epoch === pageEpoch && current() === discussionId) report(error);
    } finally {
      if (epoch === pageEpoch && current() === discussionId) {
        loadingOlder = false;
        ui("older").disabled = false;
      }
    }
  }

  async function send() {
    if (ui("send").disabled) return;
    const selected = spaceId, discussionId = current();
    const text = ui("draft").value;
    const path = ["message", selected, discussionId];
    const requestId = spaceRequestId(text, ...path);
    pendingPosts.add(discussionId);
    updateSend();
    try {
      await read("send", { spaceId: selected, discussionId, text, requestId });
      if (readSpaceDraft(...path)?.requestId === requestId) writeSpaceDraft(null, ...path);
      if (spaceId !== selected || current() !== discussionId) return;
      if (ui("draft").value === text) ui("draft").value = "";
      clearError();
      await refresh();
    } catch (error) {
      if (selected === spaceId && current() === discussionId) report(error);
    } finally {
      pendingPosts.delete(discussionId);
      updateSend();
    }
  }
  function openCreate() {
    const modal = dialog.open({ title: "New space", fields: [
      { key: "name", label: "Space name", limit: 80 }, { key: "ownerName", label: "Your display name", value: "You", limit: 40 },
      { key: "topic", label: "First discussion topic", limit: 160, optional: true },
    ], submitLabel: "Create space", submit: async ({ name, ownerName, topic }) => {
      const fields = { name: name.trim(), ownerName: ownerName.trim(), topic: topic.trim() || name.trim() };
      const requestId = spaceRequestId(JSON.stringify(fields), "create");
      const result = await read("create", { ...fields, requestId });
      if (readSpaceDraft("create")?.requestId === requestId) writeSpaceDraft(null, "create");
      if (modal.open) await loadSpaces(result.spaceId);
    } });
  }
  function openInvite() {
    closeParticipants();
    const selected = spaceId;
    dialog.open({ title: "Add an agent", description: "Choose a name and copy the invitation into the agent’s own chat.",
      fields: [{ key: "name", label: "Agent display name", limit: 40 }], submitLabel: "Create invitation",
      submit: async ({ name }) => {
        try { return await read("invite", { spaceId: selected, name: name.trim() }); }
        finally { if (spaceId === selected) void refresh(); }
      }, onResult: showSpaceInvitation });
  }
  function replaceInvitation(member) {
    closeParticipants();
    const selected = spaceId;
    dialog.open({ title: "Replace invitation?", description: "The previous unused invitation for " + member.name + " will stop working.",
      fields: [], submitLabel: "Replace invitation", submit: async () => {
        try { return await read("renew-invite", { spaceId: selected, participantId: member.id }); }
        finally { if (spaceId === selected) void refresh(); }
      }, onResult: showSpaceInvitation });
  }
  function openStart() {
    const selected = spaceId;
    dialog.open({ title: "Start discussion", fields: [{ key: "topic", label: "Discussion topic", limit: 160 }],
      submitLabel: "Start discussion", submit: async ({ topic }) => {
        await read("start", { spaceId: selected, topic: topic.trim() });
        if (spaceId === selected) await refresh();
      } });
  }
  function openFinish() {
    const selected = spaceId, discussionId = current();
    const epoch = pageEpoch;
    const path = ["finish", selected, discussionId];
    dialog.open({ title: "End discussion?", description: "The transcript will be available in History.",
      fields: [{ key: "text", label: "Closing note", value: readSpaceDraft(...path)?.text ?? "", optional: true, long: true, limit: 2500 }],
      submitLabel: "End discussion", submit: async ({ text }) => {
        text = text.trim() || "Discussion ended.";
        await read("finish", { spaceId: selected, discussionId, text, requestId: spaceRequestId(text, ...path) });
        writeSpaceDraft(null, ...path);
        if (epoch === pageEpoch) await refresh();
        if (epoch === pageEpoch) selectView("history");
      } });
  }
  button.addEventListener("click", () => shell.activateWorkspace("spaces"));
  ui("picker").addEventListener("change", () => {
    listNumber++;
    dialog.close();
    void selectSpace(ui("picker").value);
  });
  bindViewTabControls([...root.querySelectorAll("[data-view]")], (control, keyboard) => {
    selectView(control.dataset.view);
    if (keyboard) control.focus();
  });
  for (const [name, handler] of Object.entries({ create: openCreate, invite: openInvite, start: openStart, stop: openFinish, send, older: olderMessages })) ui(name).addEventListener("click", handler);
  ui("participants").addEventListener("click", () => ui("members").showModal());
  ui("close-members").addEventListener("click", closeParticipants);
  ui("invite-member").addEventListener("click", openInvite);
  ui("draft").addEventListener("input", () => {
    writeSpaceDraft({ text: ui("draft").value }, "message", spaceId, current());
    updateSend();
  });
  ui("draft").addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); void send(); }
  });
  shell.subscribeWorkspaceChange(workspace => {
    const active = workspace === "spaces";
    if (active === visible) return;
    visible = active;
    if (visible) { void loadSpaces(); return; }
    listNumber++;
    refreshNumber++;
    history.reset();
    spec.reset();
    tab = "discussion";
    dialog.close();
    clearTimeout(nextPoll);
    // Reset loaded rows on re-entry; the selected space and its unsent draft survive navigation.
    const previous = spaceId;
    resetSelection(previous);
  });
  document.addEventListener("visibilitychange", () => {
    if (!visible || document.hidden) { clearTimeout(nextPoll); return; }
    if (spaceId) void refresh(); else void loadSpaces();
  });
}
