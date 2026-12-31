import { escapeAttribute, escapeHtml } from "../../lib/text-format.js";
import { bindViewTabControls } from "../view-tabs.js";

function skillFilter(snapshot) {
  if (snapshot.builtin) return "builtin";
  return snapshot.archived ? "archived" : "active";
}

function skillRows(snapshot) {
  if (snapshot.builtin) return snapshot.items.filter((item) => item.source === "system");
  return snapshot.items.filter((item) => item.source === "personal" && item.archived === snapshot.archived);
}

function emptyMessage(snapshot) {
  if (snapshot.loading) return "Loading Skills…";
  if (snapshot.builtin) return "No ABot Skills available.";
  if (snapshot.archived) return "No archived Skills.";
  return "No personal Skills yet. Create one here or ask ABot to help.";
}

function renderSkillRow(item) {
  const id = escapeAttribute(item.skillId);
  const builtin = item.source === "system";
  const toggle = builtin ? `<label class="skills-toggle">
      <input class="workspace-switch" type="checkbox" role="switch" data-skills-toggle="${id}" aria-label="Enable ${escapeAttribute(item.name)}">
    </label>` : "";
  return `<div class="skills-list-row">
    <button type="button" class="skills-list-item" data-skill-id="${id}"
      title="${escapeAttribute(item.description)}" aria-controls="skillsDetail" aria-pressed="false">
      <strong dir="auto">${escapeHtml(item.name)}</strong>
      <span dir="auto">${escapeHtml(item.description)}</span>
    </button>${toggle}
  </div>`;
}

export function renderSkillRows(snapshot) {
  const rows = skillRows(snapshot);
  if (!rows.length) return `<p class="skills-empty">${emptyMessage(snapshot)}</p>`;
  return rows.map(renderSkillRow).join("");
}

function shouldResetSearch(previous, snapshot) {
  if (!previous) return true;
  if (skillFilter(previous) !== skillFilter(snapshot)) return true;
  if (previous.environmentId !== snapshot.environmentId) return true;
  return snapshot.creating && !previous.creating;
}

export function createSkillList(root, actions) {
  const list = root.querySelector("[data-skills-list]");
  const search = root.querySelector("[data-skills-search]");
  const noMatch = root.querySelector("[data-skills-no-match]");
  const panel = root.querySelector("[data-skills-panel]");
  const tabs = [...root.querySelectorAll("[data-skills-filter]")];
  let listMarkup = "";
  let previous;
  // The controller determines built-in support once, from the client's methods.
  const supportsBuiltin = actions.snapshot?.().supportsBuiltin;
  const controls = supportsBuiltin === false ? tabs.filter((tab) => tab.dataset.skillsFilter !== "builtin") : tabs;
  bindViewTabControls(controls, async (button, keyboard) => {
    if (button.disabled || button.hidden) return;
    if (!await actions.setFilter(button.dataset.skillsFilter)) return;
    if (keyboard && button.getAttribute("aria-selected") === "true") button.focus();
  });

  function filterList() {
    const query = search.value.trim().toLocaleLowerCase();
    const rows = list.querySelectorAll("[data-skill-id]");
    let matches = 0;
    for (const button of rows) {
      const source = button.textContent + " " + button.dataset.skillId;
      const match = !query || source.toLocaleLowerCase().includes(query);
      button.parentElement.hidden = !match;
      if (match) matches += 1;
    }
    noMatch.hidden = !rows.length || matches > 0;
  }

  search.addEventListener("input", filterList);
  list.addEventListener("change", async (event) => {
    const toggle = event.target.closest?.("[data-skills-toggle]");
    if (!toggle) return;
    const doc = toggle.ownerDocument;
    const focused = doc.activeElement === toggle;
    await actions.setBuiltinEnabled(toggle.dataset.skillsToggle, toggle.checked);
    // Disabling a pending switch can drop focus. Respect any user navigation.
    if (focused && doc.activeElement === doc.body && list.contains(toggle)) toggle.focus({ preventScroll: true });
  });

  function renderTabs(snapshot) {
    const filter = skillFilter(snapshot);
    for (const tab of tabs) {
      const selected = tab.dataset.skillsFilter === filter;
      tab.hidden = tab.dataset.skillsFilter === "builtin" && !snapshot.supportsBuiltin;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      tab.disabled = Boolean(snapshot.mutation);
    }
    panel.setAttribute("aria-labelledby", `skills-tab-${filter}`);
  }

  function render(snapshot) {
    renderTabs(snapshot);
    const reset = shouldResetSearch(previous, snapshot);
    previous = snapshot;
    if (reset) search.value = "";
    const nextList = renderSkillRows(snapshot);
    const changed = nextList !== listMarkup;
    if (changed) {
      list.innerHTML = nextList;
      listMarkup = nextList;
    }
    if (reset || changed) filterList();
    list.setAttribute("aria-busy", String(snapshot.loading));
    const buttons = list.querySelectorAll("[data-skill-id]");
    search.parentElement.hidden = !buttons.length;
    for (const button of buttons) {
      button.setAttribute("aria-pressed", String(button.dataset.skillId === snapshot.skill?.skillId));
      button.disabled = Boolean(snapshot.builtin && (snapshot.mutation || snapshot.loading));
    }
    for (const toggle of list.querySelectorAll("[data-skills-toggle]")) {
      const item = snapshot.items.find((entry) => entry.skillId === toggle.dataset.skillsToggle);
      toggle.checked = item.enabled;
      toggle.disabled = Boolean(snapshot.mutation || snapshot.loading || snapshot.reading);
    }
    return buttons.length;
  }
  return { render };
}
