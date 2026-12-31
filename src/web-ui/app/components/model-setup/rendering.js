import { needsSetupRoute, renderRouteReview, renderSetupRoute } from "../runtime-setup/route-step.js";
import { renderWizardProgress } from "../runtime-setup/wizard-shell.js";
import { escapeHtml } from "../../lib/text-format.js";
import { modelProviderLabel } from "../../lib/model-provider-traits.js";
import { formatContextWindowTokens } from "../runtime-setup/context-window.js";
import { renderSetupReasoningSummaryReview } from "../runtime-setup/reasoning-summary-fields.js";
import {
  renderConnectionField,
  renderConnectionFields,
  renderProviderChoices,
} from "../runtime-setup/connection-form.js";
import { renderWizardShell } from "../runtime-setup/wizard-shell.js";
import { NEW_MODEL_PROVIDER_CHOICES } from "./provider-choices.js";
import {
  modelProviderType,
  selectedModelProvider,
  requiresModelCredential,
} from "./validation.js";

export const MODEL_SETUP_STEPS = ["Provider", "Model", "Ready"];
export const MODEL_SETUP_ID = "addModelSetup";

export function modelSetupTitles(state) {
  return [
    state.providerList === "new" ? "Add provider" : state.providerList === "saved" ? "Add model" : "Choose a provider",
    "Add your model",
    state.applied
      ? "Model applied"
      : state.saved
        ? "Model saved"
        : "Review your model",
  ];
}

function needsProvider(state) {
  return state.providerList === "saved" && state.loaded && !state.providers.length;
}

export function renderModelHeading(dialog, state) {
  const steps = MODEL_SETUP_STEPS;
  const { step } = state;
  const title = dialog.querySelector("[data-runtime-setup-title]");
  title.textContent = modelSetupTitles(state)[step];
  const description = dialog.querySelector("[data-wizard-description]");
  description.textContent = modelSetupDescription(state);
  description.hidden = !description.textContent;
  dialog.querySelector("[data-wizard-progress]").innerHTML = renderWizardProgress(steps, step);
  dialog.querySelector("[data-wizard-mobile-progress]").textContent =
    `Step ${step + 1} of ${steps.length} · ${steps[step]}`;
}

export function modelSetupDescription(state) {
  if (state.step !== 0) return "";
  if (needsProvider(state)) return "No saved connections yet. Add a provider to get started.";
  if (state.providerList === "saved") return "Choose a saved connection.";
  if (state.providerList === "new") return "Choose a provider. You’ll save the connection with its first model.";
  return "";
}

function savedProviderChoice({ id, label, type }) {
  const details = [];
  if (label && label !== id) details.push(id);
  if (type && id !== type && modelProviderLabel(type) !== label) details.push(modelProviderLabel(type));
  return { id: `existing:${id}`, type, label: label || id, description: details.join(" · ") };
}

export function renderModelProviderChoices(state) {
  if (needsProvider(state)) return "";
  return renderProviderChoices({
    savedProviders: state.providerList === "new" ? [] : state.providers.map(savedProviderChoice),
    providers: state.providerList === "saved" ? [] : NEW_MODEL_PROVIDER_CHOICES,
    provider: state.choice,
    canManageLlama: state.canManageLlama,
    llamaMode: state.llamaMode,
    showProviderIcons: true,
  });
}

export function renderModelFields(state) {
  const provider = selectedModelProvider(state);
  const connectionName = provider?.label && provider.label !== provider.id
    ? `${provider.label} · ${provider.id}` : provider?.id;
  const credentialConfigured = provider?.credentialConfigured === true || state.credentialSavedFor === (provider?.id || state.newProviderId);
  return `${!provider ? renderConnectionField({ field: "connection-id", label: "Connection ID", value: state.newProviderId, idPrefix: MODEL_SETUP_ID, help: "A unique name for this provider connection." }) : `<p class="runtime-setup-feedback">Using ${escapeHtml(connectionName)}</p>`}
    ${renderConnectionFields({ ...state, providers: [{ id: state.choice, credentialConfigured, requiresApiKey: requiresModelCredential(state) }], provider: state.choice, providerType: modelProviderType(state), existingProvider: Boolean(provider), allowCredentialReplacement: false, modelId: state.model, contextWindowTokens: state.contextWindowTokens, baseUrl: state.baseUrl, idPrefix: MODEL_SETUP_ID })}
    ${renderConnectionField({ field: "profile-id", label: "Model profile ID", value: state.profileId, idPrefix: MODEL_SETUP_ID, placeholder: "Suggested from the model ID", help: "A unique name for this model in ABot. Existing model defaults will stay the same." })}
    ${renderSetupRoute(state, modelProviderType(state))}`;
}

export function renderModelReview(state) {
  const provider = selectedModelProvider(state);
  return `<div class="runtime-setup-result"><dl><div><dt>Connection</dt><dd>${escapeHtml(provider?.id || state.newProviderId)}</dd></div><div><dt>Model</dt><dd>${escapeHtml(state.model)}</dd></div><div><dt>Context window</dt><dd>${escapeHtml(formatContextWindowTokens(state.contextWindowTokens))}</dd></div>${renderRouteReview(state)}${renderSetupReasoningSummaryReview(modelProviderType(state), state.reasoningSummary)}<div><dt>Profile</dt><dd>${escapeHtml(state.profileId)}</dd></div></dl><p>${state.applied ? "Your model is applied. Refresh the model list to continue." : state.saved ? "Your model is saved. Apply it when your agent is idle." : "Save this model and apply the configuration. This does not send a model request."}</p></div>`;
}

export function modelSetupFooter(state) {
  const disabled = state.busy ? "disabled" : "";
  const back =
    state.step > 0 && !state.saved
      ? `<button type="button" class="runtime-setup-secondary" data-model-action="back" data-runtime-setup-action="model-back" ${disabled}>Back</button>`
      : "";
  const firstProvider = state.step === 0 && needsProvider(state);
  const label = state.busy
    ? state.busy === "saving"
      ? "Saving…"
      : state.busy === "applying"
        ? "Applying…"
        : "Loading…"
    : state.step < 2
      ? "Continue"
      : state.applied
        ? "Refresh model list"
        : state.saved
          ? "Apply model"
          : "Save and apply";
  const action = firstProvider ? "add-provider" : state.step === 2 ? "finish" : "next";
  const canContinue = state.loaded && (state.choice || firstProvider) && !state.busy &&
    (state.step !== 1 || !needsSetupRoute(state, modelProviderType(state)));
  return `<div class="model-setup-back-actions"><button type="button" class="runtime-setup-secondary" data-model-action="cancel" data-runtime-setup-action="model-cancel" ${disabled}>${state.saved ? "Close" : "Cancel"}</button>${back}</div><button type="button" class="runtime-setup-action" data-model-action="${action}" data-runtime-setup-action="model-${action}" ${canContinue ? "" : "disabled"}>${firstProvider ? "Add provider" : label}</button>`;
}

export function modelSetupMarkup(state) {
  return renderWizardShell({
    steps: MODEL_SETUP_STEPS,
    step: state.step,
    title: modelSetupTitles(state)[state.step],
    form: false,
    idPrefix: MODEL_SETUP_ID,
    panelClass: "model-setup-panel model-setup-wizard",
    content:
      '<div data-model-providers></div><form data-model-form novalidate></form><div data-model-review hidden></div><p class="runtime-setup-feedback" data-model-feedback id="addModelSetupError" role="status"></p><button type="button" class="runtime-setup-inline-action" data-model-action="reload" data-runtime-setup-action="model-reload" hidden>Try again</button>',
    footer: modelSetupFooter(state),
  });
}
