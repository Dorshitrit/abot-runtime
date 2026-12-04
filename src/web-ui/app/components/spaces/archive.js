import { formatSpaceTime, messageEntry, spaceElement, spaceListRow } from "./discussion.js";

export function createSpaceArchive({ ui, read, currentSpace, report }) {
  let generation = 0;
  let nextBefore = null;
  let discussionId = null;
  let oldest;
  function reset() {
    generation++;
    nextBefore = null;
    discussionId = null;
    oldest = undefined;
    ui("archive").hidden = true;
    ui("history-index").hidden = false;
    ui("history-list").replaceChildren();
    ui("history-more").hidden = true;
  }
  const moreMessages = ui("archive-more");
  const archivedFeed = ui("archive-feed");
  const archiveMeta = ui("archive-meta");
  const copyReference = spaceElement("button", "Copy discussion reference");
  copyReference.type = "button";
  const reference = spaceElement("input");
  reference.readOnly = true;
  reference.hidden = true;
  reference.setAttribute("aria-label", "Archived discussion reference");
  archiveMeta.after(copyReference, reference);
  copyReference.addEventListener("click", async () => {
    const id = discussionId;
    if (!id) return;
    const text = JSON.stringify({ action: "archive", discussionId: id });
    try {
      await navigator.clipboard.writeText(text);
      if (discussionId === id) copyReference.textContent = "Reference copied";
    } catch {
      if (discussionId !== id) return;
      reference.value = text;
      reference.hidden = false;
      reference.select();
      copyReference.textContent = "Text selected · use Copy";
    }
  });
  async function openTranscript(item, older = false) {
    const seq = ++generation;
    const spaceId = currentSpace();
    if (!older) {
      discussionId = item.id;
      copyReference.textContent = "Copy discussion reference";
      reference.hidden = true;
      oldest = undefined;
      ui("history-index").hidden = true;
      ui("archive").hidden = false;
      ui("archive-title").textContent = item.title;
      archiveMeta.textContent = ["Read only", formatSpaceTime(item.endedAt), item.participants.join(", ")].filter(Boolean).join(" · ");
      moreMessages.hidden = true;
      archivedFeed.replaceChildren();
    }
    moreMessages.disabled = true;
    try {
      const page = await read("state", { spaceId, discussionId, before: older ? oldest : undefined });
      if (seq !== generation) return;
      const nodes = page.messages.map(message => messageEntry(message, page.space.ownerName));
      archivedFeed.prepend(...nodes);
      if (!older && !nodes.length) archivedFeed.append(spaceElement("p", "No messages.", "spaces-muted"));
      oldest = page.messages[0]?.id;
      moreMessages.hidden = !page.hasOlder;
    } catch (error) {
      if (seq === generation) report(error);
    } finally {
      if (seq === generation) moreMessages.disabled = false;
    }
  }
  async function list(older = false) {
    if (!older) reset();
    const seq = ++generation;
    ui("history-more").disabled = true;
    try {
      const page = await read("history", { spaceId: currentSpace(), before: older ? nextBefore : undefined });
      if (seq !== generation) return;
      const rows = page.discussions.map(item => spaceListRow(item.title,
        [formatSpaceTime(item.endedAt), item.participants.join(", "), item.messageCount === 1 ? "1 message" : item.messageCount + " messages"].filter(Boolean).join(" · "),
        () => openTranscript(item)));
      ui("history-list").append(...rows);
      if (!older && !rows.length) ui("history-list").append(spaceElement("p", "Completed discussions will appear here.", "spaces-muted"));
      nextBefore = page.nextBefore;
      ui("history-more").hidden = nextBefore == null;
    } catch (error) {
      if (seq === generation) report(error);
    } finally {
      if (seq === generation) ui("history-more").disabled = false;
    }
  }
  ui("history-back").addEventListener("click", () => list());
  ui("history-more").addEventListener("click", () => list(true));
  moreMessages.addEventListener("click", () => openTranscript(null, true));
  return { reset, list, refreshIndex: () => { if (!discussionId) void list(); } };
}
