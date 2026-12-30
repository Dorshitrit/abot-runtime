import { renderAgentPortrait } from "./appearance.js";
import { escapeHtml as html } from "../../lib/text-format.js";
import { renderAgentProjectSelector } from "./project-selector.js";

const focus = {
  research: "research and comparisons", writing: "writing and editing",
  coding: "coding and troubleshooting", planning: "planning and organizing", everyday: "everyday tasks",
};

const paths = {
  plus: "M12 5v14 M5 12h14",
  spark: "M10 3 12.4 10 19 12.5 12.4 15 10 22 7.6 15 1 12.5 7.6 10Z M19 2v6 M16 5h6",
  edit: "M15 5l4 4M4 20l4-1 13-13-4-4L4 15Z M12 20h9",
  down: "m6 9 6 6 6-6",
  folder: "M3 6a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z M3 10h18",
  check: "m5 12 5 5L20 7",
  sliders: "M4 6h5m4 0h7M4 18h9m4 0h3M4 12h11m4 0h1M9 4v4m6 2v4m-2 2v4",
};
function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

function button(action, label, glyph = "", primary = false) {
  return `<button type="button" class="${primary ? "agents-primary" : "agents-plain"}" data-agent-setup="${action}">
    ${glyph ? icon(glyph) : ""}<span>${label}</span></button>`;
}

function greeting(state) {
  if (state.started) return `<div class="agents-setup-actions is-resume">${button("open", "Resume setup", "sliders")}${button("skip", "Skip setup")}</div>`;
  return `<div class="agents-setup-welcome">
    <div class="agents-setup-portrait">${renderAgentPortrait({definition:{icon:state.icon}})}</div>
    <h3>Hi, I’m <bdi>${html(state.name)}</bdi></h3>
    <p>How should I help with ${focus[state.role] || "your work"}? You can edit my suggestions before saving.</p>
    <div class="agents-setup-actions">${button("suggest", "Suggest instructions", "spark", true)}${button("open", "Write my own", "edit")}</div>
    ${button("skip", "Skip setup")}
  </div>`;
}

export function renderSetupProject(state) {
  const picker = renderAgentProjectSelector({ projectId: state.projectId, projects: state.projects, error: state.projectError, canCreate: state.canCreate, disabled: Boolean(state.pending) });
  const create = state.canCreate && !state.loading ? button("new-project", "New project", "plus") : "";
  return icon("folder") + picker + create + (state.projectError ? button("reload", "Reload projects") : "");
}

function editor(state) {
  return `<div class="agents-setup-heading">
      <strong>${icon("sliders")}Working instructions</strong>
      <button type="button" class="agents-plain" data-agent-setup="collapse" title="Minimize setup" aria-label="Minimize setup">${icon("down")}</button>
    </div>
    <div class="agents-setup-paper">
      <textarea name="guidance" dir="auto" rows="4" maxlength="2000" aria-label="Working instructions" placeholder="How should I work with you?">${html(state.guidance)}</textarea>
      <details class="agents-setup-refine"${state.preferences ? " open" : ""}>
        <summary>${icon("spark")}${state.suggested ? "Refine with me" : "Help me write"}${icon("down")}</summary>
        <div><textarea name="preferences" aria-label="What should I change?" dir="auto" rows="2" maxlength="2000" placeholder="What would you like to change?">${html(state.preferences)}</textarea>
        ${button("suggest", "Update draft", "spark")}</div>
      </details>
    </div>
    <div data-setup-project>${renderSetupProject(state)}</div>
    <div class="agents-setup-actions is-decision">
      ${button("skip", "Skip setup")}
      <details class="agents-setup-info"><summary>How it works</summary><p>I’ll use these instructions in my work sessions. Leave out secrets. Check existing schedules after saving.</p></details>
      ${button("confirm", "Save instructions", "check", true)}
    </div>`;
}

export function renderChatSetup(state) {
  if (state.suggesting) return `<div class="agents-setup-heading is-thinking"><span role="status">${icon("spark")}${html(state.pending)}</span>${button("skip", "Skip setup")}</div>`;
  const content = state.editing ? editor(state) : greeting(state);
  return `<fieldset${state.pending ? " disabled" : ""}>${content}</fieldset>
    <p role="status">${html(state.pending || "")}</p>
    <p role="alert">${html(state.error || "")}</p>`;
}
