import { MODEL_EXECUTION_ROUTES, renderModelRouteChoices } from "../model-route-choices.js";
import { canEditSetupConnection } from "./connection-state.js";

export function offersRoute(providerType) {
  return providerType === "ollama" || providerType === "llamacpp";
}

function selectedPolicy(state, providerType) {
  // An empty selection after a connection switch must not fall back to a saved policy.
  if (state.executionPolicy !== undefined) return state.executionPolicy;
  const saved = state.existingModel;
  if (saved?.provider === providerType)
    return saved.effectiveExecutionPolicy || "supervisor-worker-v1";
  return "";
}

export function needsSetupRoute(state, providerType = state.provider) {
  return offersRoute(providerType) && !selectedPolicy(state, providerType);
}

export function selectSetupRoute(state, providerType, field, action) {
  if (state.step !== 1 || field?.dataset.runtimeSetupField !== "execution-policy" ||
      !offersRoute(providerType) || !canEditSetupConnection(state) ||
      !Object.hasOwn(MODEL_EXECUTION_ROUTES, field.value)) return false;
  if (state.executionPolicy !== field.value && state.tablesAccess === "enabled")
    state.tablesAccess = "default";
  state.executionPolicy = field.value;
  // A managed server may still be waiting for a model. Release only the route requirement.
  if (action?.hasAttribute?.("data-managed-disabled")) action.setAttribute("data-managed-disabled", "false");
  else if (action) action.disabled = false;
  return true;
}

export function renderSetupRoute(state, providerType = state.provider) {
  if (!offersRoute(providerType) || !canEditSetupConnection(state)) return "";
  return `<fieldset class="config-route-options">
    <legend>Execution route</legend>
    ${renderModelRouteChoices({
      selected: selectedPolicy(state, providerType),
      detailed: true,
      attributes: () => 'name="setupExecutionRoute" data-runtime-setup-field="execution-policy" required',
    })}
  </fieldset>`;
}

export function renderRouteReview(state) {
  const route = MODEL_EXECUTION_ROUTES[state.executionPolicy];
  return route ? `<div><dt>Execution route</dt><dd>${route.name} · ${route.label}</dd></div>` : "";
}
