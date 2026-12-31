import { handleMenuNavigation } from "../menu-navigation.js";
import { escapeHtml } from "../../lib/text-format.js";
import { scheduleIcon } from "./icons.js";
import { scheduleModelIdentities } from "./model-identity.js";

function modelChoices(models, savedId) {
  const identities = scheduleModelIdentities(models);
  const choices = [...identities.values()];
  if (savedId && !identities.has(savedId)) {
    choices.unshift({ id: savedId, label: `${savedId} (unavailable)`, provider: "", icon: "" });
  }
  return choices.map((choice) => ({ ...choice, subtitle: profileSubtitle(choice) }));
}

function profileSubtitle({ id, label }) {
  if (label === id || label === `${id} (unavailable)`) return "";
  if (label.endsWith(` · ${id}`)) return "";
  return id;
}

function modelOption({ id, label, provider, subtitle }, selectedId) {
  const description = [label, provider, subtitle].filter(Boolean).join(" · ");
  return `<option value="${escapeHtml(id)}"${id === selectedId ? " selected" : ""}>${escapeHtml(description)}</option>`;
}

function modelChoice({ id, label, provider, icon, subtitle }) {
  const profile = subtitle ? `<small dir="auto">${escapeHtml(subtitle)}</small>` : "";
  const connection = provider
    ? `<span class="schedule-model-connection">${icon}<span dir="auto">${escapeHtml(provider)}</span></span>`
    : "";
  return `<button type="button" class="schedule-model-choice" role="menuitemradio" tabindex="-1" data-profile-option="${escapeHtml(id)}">
    <span class="schedule-model-content">
      <span class="schedule-model-name"><strong dir="auto">${escapeHtml(label)}</strong>${profile}</span>
      ${connection}
    </span>${scheduleIcon("check")}</button>`;
}

export function scheduleModelField(models, selectedId, savedId) {
  const choices = modelChoices(models, savedId);
  return `<div class="schedule-model-picker">
    <span id="schedule-model-label">Model</span>
    <select name="modelProfileId" required aria-labelledby="schedule-model-label">
      <option value="">Choose a model</option>${choices.map((model) => modelOption(model, selectedId)).join("")}
    </select>
    <button type="button" data-model-trigger aria-labelledby="schedule-model-label schedule-model-current"
      aria-describedby="schedule-model-error" aria-haspopup="menu" aria-controls="schedule-model-options" aria-expanded="false" hidden>
      <span id="schedule-model-current" class="schedule-model-content"></span>${scheduleIcon("down")}
    </button>
    <div class="schedule-model-choices" role="menu" aria-label="Models and providers" id="schedule-model-options" hidden>
      ${choices.map(modelChoice).join("")}
    </div>
    <small id="schedule-model-error" class="schedule-model-error" role="alert" hidden></small>
  </div>`;
}

// The required native select remains the source for validation, draft tracking and submission.
export function bindScheduleModelPicker(form) {
  const picker = form.querySelector(".schedule-model-picker");
  const select = picker.querySelector("select");
  const trigger = picker.querySelector("[data-model-trigger]");
  const current = trigger.querySelector(".schedule-model-content");
  const menu = picker.querySelector('[role="menu"]');
  const choices = [...menu.querySelectorAll("[data-profile-option]")];
  const error = picker.querySelector(".schedule-model-error");
  if (!choices.length) return;

  function selectedChoice() {
    return choices.find((item) => item.dataset.profileOption === select.value);
  }

  function refresh() {
    const choice = selectedChoice();
    for (const item of choices) item.setAttribute("aria-checked", String(item === choice));
    current.innerHTML = choice?.querySelector(".schedule-model-content").innerHTML || "Choose a model";
    error.textContent = "";
    trigger.setAttribute("aria-invalid", "false");
    error.hidden = true;
  }

  function close() {
    trigger.setAttribute("aria-expanded", "false");
    menu.hidden = true;
  }

  function open(fromEnd = false) {
    const bounds = trigger.getBoundingClientRect?.();
    const viewport = trigger.ownerDocument.defaultView?.innerHeight;
    menu.dataset.opensAbove = String(bounds?.top > viewport / 2);
    trigger.setAttribute("aria-expanded", "true");
    menu.hidden = false;
    (selectedChoice() || choices.at(fromEnd ? -1 : 0)).focus();
  }

  function choose(item) {
    const next = item.dataset.profileOption;
    close();
    trigger.focus();
    if (next === select.value) return;
    select.value = next;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }

  for (const item of choices) item.addEventListener("click", () => choose(item));
  trigger.addEventListener("click", () => menu.hidden ? open() : close());
  trigger.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    open(event.key === "ArrowUp");
  });
  menu.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return handleMenuNavigation(event, menu);
    event.preventDefault();
    event.stopPropagation();
    close();
    trigger.focus();
  });
  picker.addEventListener("mousedown", (event) => {
    // Keep focus inside the picker until the click, even on browsers that blur buttons on press.
    if (event.target.closest("button")) event.preventDefault();
  });
  picker.addEventListener("focusout", (event) => {
    if (!picker.contains(event.relatedTarget)) close();
  });
  select.addEventListener("change", refresh);
  select.addEventListener("invalid", (event) => {
    event.preventDefault();
    error.textContent = select.validationMessage;
    error.hidden = false;
    trigger.setAttribute("aria-invalid", "true");
    if (form.querySelector(":invalid") === select) trigger.focus();
  });
  select.hidden = true;
  trigger.hidden = false;
  refresh();
}
