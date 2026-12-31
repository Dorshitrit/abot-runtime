import { offersRoute } from "./route-step.js";
import { canEditSetupConnection } from "./connection-state.js";

function usesExecutionAgent(state) {
  if (state.executionPolicy) return state.executionPolicy === "execution-agent-v1";
  const saved = state.existingModel;
  if (saved?.provider === state.provider && saved.effectiveExecutionPolicy)
    return saved.effectiveExecutionPolicy === "execution-agent-v1";
  return !offersRoute(state.provider);
}

function allowsTables(state) {
  return usesExecutionAgent(state) ? state.tablesAccess !== "disabled" : state.tablesAccess === "enabled";
}

export function renderProfileTables(state) {
  const help = usesExecutionAgent(state)
    ? "EA can use tables and Agent Notes when access is on for this environment. Turn this off to block both for this model."
    : "SA can work with tables when access is on for this environment. Sharing your preferences and summary is optional.";
  return `<label class="runtime-setup-field runtime-setup-reasoning-toggle">
    <span class="runtime-setup-reasoning-toggle-label">
      <input type="checkbox" data-runtime-setup-field="model-tables" ${allowsTables(state) ? "checked" : ""} ${canEditSetupConnection(state) ? "" : "disabled"}>
      Allow this model to use Tables
    </span>
    <small>${help} You’ll set environment access in the Tables step.</small>
  </label>`;
}

export function updateProfileTables(state, checked) {
  if (!canEditSetupConnection(state)) return;
  const ea = usesExecutionAgent(state);
  state.tablesAccess = checked ? (ea ? "default" : "enabled") : "disabled";
}

// Only the permission explanation depends on the route. Leave connection inputs mounted.
export function refreshProfileTables(state, container) {
  const slot = container.querySelector("[data-setup-profile-tables]");
  if (!slot) return;
  slot.innerHTML = renderProfileTables(state);
  slot.hidden = false;
}

function profileAccessNotice(state) {
  if (!allowsTables(state)) return "Tables and Agent Notes are off for this model. You can change this in Models.";
  if (usesExecutionAgent(state)) return "With access on, this model can use tables and read and edit Agent Notes.";
  return "With access on, this model can use tables. Share preferences and a read-only summary separately in Agent Notes.";
}

export function renderProfileAccessNotice(state) {
  return `<p class="runtime-setup-feedback">${profileAccessNotice(state)}</p>`;
}
