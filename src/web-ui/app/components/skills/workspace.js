import { confirmDialog } from "../confirmation-dialog.js";
import { renderMarkdown } from "../../lib/text-format.js";
import { workspaceIcon } from "../workspace-icon.js";
import { createSkillList } from "./list.js";
export { renderSkillRows } from "./list.js";

/** Mounts the existing shell's navigation/panel contract without growing index.html. */
export function mountSkillsWorkspace(dom, documentRoot = document) {
  const button = documentRoot.createElement("button");
  button.id = "skillsWorkspaceButton";
  button.className = "rail-button";
  button.type = "button";
  button.setAttribute("aria-label", "Open Skills");
  button.setAttribute("aria-controls", "skillsWorkspacePanel");
  button.title = "Skills";
  button.innerHTML = `<span class="rail-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><rect x="5" y="3" width="14" height="18" rx="2" /><path d="m8 9 1 1 2-2m2 1h3m-8 6 1 1 2-2m2 1h3" /></svg></span><span class="rail-button-label">Skills</span>`;
  dom.memoryWorkspaceButton.after(button);
  const panel = documentRoot.createElement("section");
  panel.id = "skillsWorkspacePanel";
  panel.className = "workspace-page-panel skills-workspace-panel";
  panel.hidden = true;
  panel.inert = true;
  panel.setAttribute("aria-hidden", "true");
  panel.setAttribute("aria-labelledby", "skillsWorkspaceTitle");
  panel.innerHTML = `<header class="workspace-page-header"><div class="workspace-page-heading"><h2 id="skillsWorkspaceTitle">Skills</h2></div><button type="button" class="workspace-page-back" data-skills-close>Back to chat</button></header><div class="workspace-page-body" data-skills-root></div>`;
  dom.app.append(panel);
  Object.assign(dom, { skillsWorkspaceButton: button, skillsWorkspacePanel: panel,
    closeSkillsWorkspaceButton: panel.querySelector("[data-skills-close]"), skillsRoot: panel.querySelector("[data-skills-root]") });
}

function workspaceMarkup() {
  return `<div class="workspace-sheet skills-workspace-content">
    <div class="view-tabs-bar">
      <div class="view-tabs-list" role="tablist" aria-label="Skill lists">
        <button type="button" class="view-tab" role="tab" id="skills-tab-active" data-skills-filter="active" aria-controls="skillsPanel" aria-selected="true">Personal</button>
        <button type="button" class="view-tab" role="tab" id="skills-tab-archived" data-skills-filter="archived" aria-controls="skillsPanel" aria-selected="false" tabindex="-1">Archived</button>
        <button type="button" class="view-tab" role="tab" id="skills-tab-builtin" data-skills-filter="builtin" aria-controls="skillsPanel" aria-selected="false" tabindex="-1" hidden>ABot</button>
      </div>
      <div class="skills-toolbar-actions">
        <button type="button" class="workspace-link" data-skills-refresh aria-label="Refresh Skills" title="Refresh Skills">${workspaceIcon("refresh")}</button>
        <button type="button" class="workspace-action primary-button" data-skills-new>${workspaceIcon("plus")}New Skill</button>
      </div>
    </div>
    <section id="skillsPanel" data-skills-panel role="tabpanel" aria-labelledby="skills-tab-active">
      <p class="skills-feedback" data-skills-intro role="status" hidden></p>
      <p class="skills-feedback" role="alert" data-skills-error hidden></p>
      <p class="skills-feedback" role="status" data-skills-message hidden></p>
      <div class="skills-layout" data-skills-layout>
        <div class="skills-library">
          <label class="workspace-search">${workspaceIcon("search")}<input type="search" data-skills-search placeholder="Find a Skill" aria-label="Find a Skill" dir="auto"></label>
          <div class="skills-list" data-skills-list></div>
          <p class="skills-empty" data-skills-no-match role="status" hidden>No matching Skills.</p>
        </div>
        <section id="skillsDetail" class="skills-detail" aria-label="Skill details" data-skills-detail>
          <button type="button" class="workspace-link" data-skills-back>${workspaceIcon("back")}All Skills</button>
          <p class="skills-empty" data-skills-placeholder>Select a Skill to read or edit it.</p>
          <article class="markdown-body skills-builtin-content" id="skillsBuiltinContent" data-skills-builtin-content dir="auto" hidden></article>
          <form data-skills-form hidden>
            <div data-skills-creation-fields hidden>
              <h3>New Skill</h3>
              <label class="skills-creation-label">Name<input type="text" data-skills-new-name maxlength="160" dir="auto" required disabled></label>
              <label class="skills-creation-label">Description<textarea spellcheck="false" data-skills-new-description rows="2" maxlength="512" dir="auto" required disabled></textarea></label>
            </div>
            <div data-skills-saved-metadata>
              <h3 dir="auto" data-skills-name></h3>
              <p dir="auto" class="skills-description" data-skills-description></p>
              <p class="skills-id">ID <span dir="ltr" data-skills-id></span></p>
            </div>
            <p class="skills-archived-note" data-skills-archived-note hidden>Archived Skills are unavailable to models. Restore this Skill to use or edit it.</p>
            <label class="skills-content-label">Content<textarea spellcheck="false" data-skills-content rows="13" dir="auto" maxlength="65536" required></textarea></label>
            <div class="skills-editor-actions">
              <button class="workspace-link" type="button" data-skills-archive>${workspaceIcon("archive")}Archive</button>
              <button class="workspace-action" type="button" data-skills-cancel hidden>Cancel</button>
              <button class="workspace-action" type="button" data-skills-reload>Reload saved</button>
              <button class="workspace-action primary-button" type="submit" data-skills-save>Save changes</button>
              <button class="workspace-action primary-button" type="button" data-skills-restore hidden>${workspaceIcon("restore")}Restore</button>
            </div>
          </form>
        </section>
      </div>
    </section>
  </div>`;
}

function placeholderText(snapshot) {
  if (snapshot.reading) return "Loading Skill…";
  if (snapshot.builtin) return "Select an ABot Skill to read it.";
  return "Select a Skill to read or edit it.";
}

function builtinStatus(snapshot) {
  if (!snapshot.builtin) return "";
  if (snapshot.mutation) return `Saving changes in ${snapshot.environmentId}…`;
  return snapshot.message || `ABot Skills are read-only. Switches apply only to ${snapshot.environmentId}.`;
}

export function createSkillsWorkspace({ root, actions, confirmArchive = (message) => confirmDialog(message, { title: "Archive Skill", confirmLabel: "Archive", tone: "danger" }) }) {
  root.innerHTML = workspaceMarkup();
  const find = (selector) => root.querySelector(selector);
  const list = createSkillList(root, actions);
  const layout = find("[data-skills-layout]");
  const back = find("[data-skills-back]");
  const reader = find("[data-skills-builtin-content]");
  const form = find("[data-skills-form]");
  const content = find("[data-skills-content]");
  const nameInput = find("[data-skills-new-name]");
  const descriptionInput = find("[data-skills-new-description]");
  let current;
  async function openSkill(button) {
    const id = button.dataset.skillId;
    if (!await actions.select(id)) return;
    if (current?.skill?.skillId !== id) return;
    layout.dataset.showDetails = "true";
    back.focus({ preventScroll: true });
  }

  function returnToSkills() {
    layout.dataset.showDetails = "false";
    const selected = find('[data-skill-id][aria-pressed="true"]');
    if (selected && !selected.parentElement.hidden) return selected.focus();
    find("[data-skills-search]").focus();
  }

  async function archiveSkill() {
    const original = current;
    const warning = current?.dirty ? " Unsaved edits will be discarded." : "";
    if (!await confirmArchive(`Archive this Skill? Models will no longer discover or read it.${warning}`)) return;
    if (current.skill !== original.skill || current.draft !== original.draft) return;
    void actions.archive();
  }

  back.addEventListener("click", returnToSkills);
  root.addEventListener("click", (event) => {
    const selected = event.target.closest?.("[data-skill-id]");
    if (selected) void openSkill(selected);
    if (event.target.closest?.("[data-skills-new]")) actions.beginCreate();
    if (event.target.closest?.("[data-skills-cancel]")) actions.cancelCreate();
    if (event.target.closest?.("[data-skills-refresh]")) void actions.refresh();
    if (event.target.closest?.("[data-skills-reload]")) void actions.reloadSelected();
    if (event.target.closest?.("[data-skills-restore]")) void actions.restore();
    if (event.target.closest?.("[data-skills-archive]")) void archiveSkill();
  });
  nameInput.addEventListener("input", () => actions.setCreationField("name", nameInput.value));
  descriptionInput.addEventListener("input", () => actions.setCreationField("description", descriptionInput.value));
  content.addEventListener("input", () => actions.setDraft(content.value));
  form.addEventListener("submit", (event) => { event.preventDefault(); void actions.save(); });
  function render(snapshot) {
    if (!current) layout.dataset.showDetails = String(Boolean(snapshot.skill));
    const previousContent = current?.builtin && current.skill?.content;
    current = snapshot;
    const builtin = snapshot.builtin === true;
    const busy = Boolean(snapshot.mutation);
    const count = list.render(snapshot);
    const guidance = builtinStatus(snapshot);
    const intro = find("[data-skills-intro]");
    intro.hidden = !guidance;
    if (intro.textContent !== guidance) intro.textContent = guidance;
    for (const [selector, message] of [["[data-skills-error]", snapshot.error], ["[data-skills-message]", builtin ? "" : snapshot.message]]) {
      const element = find(selector); element.textContent = message; element.hidden = !message;
    }
    const skill = snapshot.skill;
    const creating = snapshot.creating === true;
    const editing = Boolean(skill) || creating;
    const archived = skill?.archived === true;
    layout.dataset.empty = String(!count);
    layout.dataset.editing = String(editing);
    if (!editing && !snapshot.reading) layout.dataset.showDetails = "false";
    if (creating) layout.dataset.showDetails = "true";
    if (editing && !count) layout.dataset.showDetails = "true";
    back.hidden = creating || !count;
    find("[data-skills-new]").hidden = builtin || creating;
    find("[data-skills-new]").disabled = busy;
    find("[data-skills-refresh]").disabled = builtin && (busy || snapshot.loading || snapshot.reading);
    const placeholder = find("[data-skills-placeholder]");
    placeholder.hidden = editing;
    placeholder.textContent = placeholderText(snapshot);
    form.hidden = builtin || !editing;
    reader.hidden = !builtin || !skill;
    if (reader.hidden) reader.textContent = "";
    if (!reader.hidden && previousContent !== skill.content) reader.innerHTML = renderMarkdown(skill.content);
    if (builtin || !editing) return;
    find("[data-skills-creation-fields]").hidden = !creating;
    find("[data-skills-saved-metadata]").hidden = creating;
    nameInput.disabled = !creating || busy;
    descriptionInput.disabled = !creating || busy;
    if (nameInput.value !== (snapshot.name || "")) nameInput.value = snapshot.name || "";
    if (descriptionInput.value !== (snapshot.description || "")) descriptionInput.value = snapshot.description || "";
    find("[data-skills-name]").textContent = skill?.name || "";
    find("[data-skills-description]").textContent = skill?.description || "";
    find("[data-skills-id]").textContent = skill?.skillId || "";
    if (content.value !== snapshot.draft) content.value = snapshot.draft;
    content.readOnly = archived;
    content.disabled = busy;
    find("[data-skills-archived-note]").hidden = !archived;
    find("[data-skills-save]").hidden = archived;
    find("[data-skills-save]").disabled = cannotSave(snapshot);
    const saveLabels = { create: "Creating…", save: "Saving…" };
    find("[data-skills-save]").textContent = saveLabels[snapshot.mutation] || (creating ? "Create Skill" : "Save changes");
    find("[data-skills-cancel]").hidden = !creating;
    find("[data-skills-reload]").hidden = creating;
    find("[data-skills-archive]").hidden = creating || archived;
    find("[data-skills-restore]").hidden = creating || !archived;
    for (const selector of ["[data-skills-cancel]", "[data-skills-reload]", "[data-skills-archive]", "[data-skills-restore]"])
      find(selector).disabled = busy;
  }
  return { render };
}

function cannotSave(snapshot) {
  if (snapshot.mutation || !snapshot.dirty || !snapshot.draft.trim()) return true;
  if (!snapshot.creating) return false;
  if (!snapshot.name.trim()) return true;
  return !snapshot.description.trim();
}
