import { escapeAttribute, escapeHtml, textOf } from "../../lib/text-format.js";
import { isConfigObject, resolveModelExecutionRoute } from "./config-model.js";
import { MODEL_EXECUTION_ROUTES, renderModelRouteChoices } from "../model-route-choices.js";

export function modelExecutionField(dashboard, file, key) {
  const profile = dashboard?.files?.runtime?.config?.models?.profiles?.[file.id];
  const inline = textOf(profile?.configRef).trim() && profile.execution;
  // As in mergeModelProfileSources, an empty inline block resets both fields.
  const overridden = isConfigObject(inline) &&
    (Object.hasOwn(inline, key) || Object.keys(inline).length === 0);
  return {
    value: overridden ? inline[key] : file.config?.execution?.[key],
    overridden,
  };
}

export function modelRoutePresentation(dashboard, file) {
  const { value, overridden } = modelExecutionField(dashboard, file, "policy");
  const route = resolveModelExecutionRoute(value);
  const name = MODEL_EXECUTION_ROUTES[route.policy]?.name ?? "?";
  return { ...route, name, overridden };
}

export function renderRouteOptions(file, route) {
  return `<fieldset class="config-route-options">
    <legend>Execution route</legend>
    ${renderModelRouteChoices({
      selected: route.policy,
      disabled: route.overridden,
      attributes: (policy) => `name="configModelExecutionRoute"
              data-config-action="field" data-kind="${escapeAttribute(file.kind)}"
              data-id="${escapeAttribute(file.id)}" data-value-type="execution-policy" data-policy="${policy}"
              data-path="${escapeAttribute(JSON.stringify(["execution", "policy"]))}"`,
    })}
    ${route.supported ? "" : `<p class="error-text">${escapeHtml(route.label)} · ${escapeHtml(route.description)}</p>`}
    ${route.overridden ? "<p>The Runtime profile controls this route. Edit it in Raw JSON.</p>" : ""}
  </fieldset>`;
}
