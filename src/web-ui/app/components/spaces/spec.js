import { spaceElement, spaceListRow } from "./discussion.js";
import { readSpaceDraft, writeSpaceDraft } from "../../services/spaces-drafts.js";

export function createSpaceSpec({ ui, read, currentSpace, activeDiscussion, dialog, report }) {
  let generation = 0;
  let opened = 0;
  let nextAfter = null;
  let loadedPages = 0;
  let loading = false;
  let refreshRequested = false;
  const rows = new Map();
  const add = ui("add-section");
  const listRoot = ui("sections");
  const more = ui("spec-more");
  function reset() {
    generation++;
    opened++;
    nextAfter = null;
    loadedPages = 0;
    loading = false;
    refreshRequested = false;
    rows.clear();
    listRoot.replaceChildren();
    more.hidden = true;
  }
  async function list(append = false) {
    if (loading) {
      if (!append) refreshRequested = true;
      return;
    }
    const seq = generation;
    const spaceId = currentSpace();
    add.hidden = !activeDiscussion();
    loading = true;
    more.disabled = true;
    try {
      let after = append ? nextAfter : undefined;
      const pages = append ? 1 : Math.max(1, loadedPages);
      for (let index = 0; index < pages; index++) {
        const page = await read("spec-list", { spaceId, after });
        if (seq !== generation) return;
        for (const section of page.sections) {
          const detail = "Revision " + section.version + " · " + section.author;
          const row = rows.get(section.key);
          if (row) {
            if (row.lastElementChild.textContent !== detail) row.lastElementChild.textContent = detail;
          } else {
            if (!rows.size) listRoot.replaceChildren();
            const entry = spaceListRow(section.key, detail, () => openSection(section.key));
            rows.set(section.key, entry);
            listRoot.append(entry);
          }
        }
        after = page.nextAfter;
        if (after == null) break;
      }
      if (!rows.size && !listRoot.firstChild) listRoot.append(spaceElement("p", "No shared sections yet.", "spaces-muted"));
      nextAfter = after;
      loadedPages = append ? loadedPages + 1 : pages;
      more.hidden = nextAfter == null;
    } catch (error) {
      if (seq === generation) report(error);
    } finally {
      if (seq === generation) {
        loading = more.disabled = false;
        if (refreshRequested) { refreshRequested = false; void list(); }
      }
    }
  }
  async function openSection(key = "") {
    const spaceId = currentSpace();
    const discussionId = activeDiscussion();
    const seq = generation;
    const ticket = ++opened;
    try {
      const section = key ? await read("spec-get", { spaceId, key }) : { key: "", text: "", version: 0 };
      if (seq !== generation || ticket !== opened) return;
      const path = ["spec", spaceId, key];
      const newSectionPath = ["spec", spaceId, ""];
      // Concurrent creators can choose the same name. Let the existing row reopen that unsaved draft.
      const newDraft = key ? readSpaceDraft(...newSectionPath) : null;
      const ownDraft = readSpaceDraft(...path);
      const matchingNew = !ownDraft && newDraft?.key?.trim() === key ? newDraft : null;
      const saved = ownDraft || matchingNew;
      if (matchingNew) {
        writeSpaceDraft(matchingNew, ...path);
        writeSpaceDraft(null, ...newSectionPath);
      }
      const editable = Boolean(discussionId);
      const diverged = saved && saved.version !== section.version;
      dialog.open({
        title: key || "New specification section",
        description: key ? "Revision " + section.version : undefined,
        fields: [
          { key: "key", label: "Section name", value: editable && saved ? saved.key : section.key, limit: 80, readonly: Boolean(key) || !editable },
          { key: "text", label: "Content", value: editable && saved ? saved.text : section.text, long: true, limit: 2500, readonly: !editable },
          ...(editable && diverged ? [{ key: "current", label: "Latest saved content", value: section.text, long: true, readonly: true, optional: true }] : []),
        ],
        notice: editable && diverged ? "A newer revision is shown for comparison. Review your draft and merge changes before saving." : undefined,
        submitLabel: editable ? "Save section" : undefined,
        saveDraft: editable ? values => writeSpaceDraft({ key: values.key, text: values.text, version: section.version }, ...path) : undefined,
        submit: async values => {
          writeSpaceDraft({ key: values.key, text: values.text, version: section.version }, ...path);
          try {
            await read("spec-set", { spaceId, discussionId, key: values.key.trim(), text: values.text, version: section.version });
          } catch (error) {
            if (error.status === 409) {
              if (seq === generation) void list();
              throw new Error("The section or discussion changed. Your draft is saved. Close and open the named section to review its latest revision.");
            }
            throw error;
          }
          const pending = readSpaceDraft(...path);
          if (pending?.key === values.key && pending.text === values.text) writeSpaceDraft(null, ...path);
          if (seq === generation) void list();
        },
      });
    } catch (error) {
      if (seq === generation && ticket === opened) report(error);
    }
  }
  add.addEventListener("click", () => openSection());
  more.addEventListener("click", () => list(true));
  return { reset, list, sync: () => { add.hidden = !activeDiscussion(); } };
}
