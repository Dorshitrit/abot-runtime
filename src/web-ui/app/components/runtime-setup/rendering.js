import { renderProfileTables, renderProfileAccessNotice } from "./profile-tables.js";
import { needsSetupRoute, renderRouteReview, renderSetupRoute } from "./route-step.js";
import { escapeHtml } from "../../lib/text-format.js";
import { formatContextWindowTokens } from "./context-window.js";
import { renderSetupReasoningSummaryReview } from "./reasoning-summary-fields.js";
import {
  canEditSetupConnection,
  setupConnectionSubmitLabel,
} from "./connection-state.js";
import {
  renderProviderChoices,
  renderConnectionFields,
} from "./connection-form.js";
import { isOnboardingPluginSelected } from "./plugin-pages.js";
import { renderWizardShell } from "./wizard-shell.js";
import { modelProviderTraits } from "../../lib/model-provider-traits.js";

function connectionStepDescription({ provider, llamaMode }) {
  if (provider === "llamacpp" && llamaMode === "managed") return "Choose a local model for ABot to run with llama.cpp.";
  if (provider === "llamacpp") return "Connect to the llama.cpp server you started.";
  const traits = modelProviderTraits(provider);
  if (!traits.label) return "Connect ABot to your model provider.";
  return traits.defaultAddress
    ? `Connect ABot to your ${traits.label} server.`
    : `Connect ABot to your ${traits.label} account.`;
}

const STEP_LABELS = ["Provider", "Connection", "Embedding", "Plugins", "Ready"];

function setupCompletionMessage(state) {
  if (state.finishAttempted && state.activation?.status === "ready")
    return "Your setup is applied. Continue to your first conversation.";
  if (state.applying) return "Your settings are saved.";
  if (!state.finishAttempted) return "Apply your choices to start your first conversation.";
  return state.activation?.message || "Your settings are saved. Try again when your agent is idle.";
}

function memorySummary(state, memory) {
  if (memory?.enabled) return escapeHtml(memory.model || "Configured");
  const later = "Set up later in Memory → Setup";
  if (state.applying || state.finishAttempted) return later;
  return `<button type="button" class="runtime-setup-inline-action" data-runtime-setup-action="review-embedding">Set up now</button> · ${later}`;
}

function readyMarkup(state, optional) {
  const message = setupCompletionMessage(state);
  const selectedPlugins = (optional.plugins?.plugins || []).filter(
    isOnboardingPluginSelected,
  ).length;
  return `<div class="runtime-setup-result"><p>${escapeHtml(message)}</p><dl>
    <div><dt>Provider</dt><dd>${escapeHtml(state.providers.find((provider) => provider.id === state.provider)?.label || state.provider)}</dd></div>
    <div><dt>Model</dt><dd>${escapeHtml(state.modelId)}</dd></div>
    <div><dt>Context window</dt><dd>${escapeHtml(formatContextWindowTokens(state.contextWindowTokens))}</dd></div>
    ${renderRouteReview(state)}
    ${renderSetupReasoningSummaryReview(state.provider, state.reasoningSummary)}
    <div><dt>Memory</dt><dd>${memorySummary(state, optional.memory)}</dd></div>
    <div><dt>Plugins</dt><dd>${selectedPlugins} selected</dd></div>
    ${optional.tablesSummary || ""}
    ${optional.unpairedComputer ? '<div><dt>Computer access</dt><dd role="status">Computer not paired. You can connect it later from Home.</dd></div>' : ""}
  </dl></div>`;
}

function statusMarkup(state, availability) {
  if (state.error)
    return `<p class="runtime-setup-feedback error" id="runtimeSetupError" role="alert">${escapeHtml(state.error)}</p>`;
  if (state.loading)
    return '<p class="runtime-setup-feedback" role="status">Loading connection options…</p>';
  if (state.applying)
    return '<p class="runtime-setup-feedback" role="status">Applying your connection…</p>';
  if (state.saving)
    return '<p class="runtime-setup-feedback" role="status">Saving your connection…</p>';
  if (availability.status === "checking")
    return '<p class="runtime-setup-feedback" role="status">Checking the model catalog…</p>';
  if (availability.status === "error")
    return `<p class="runtime-setup-feedback error" role="alert">Could not check the model catalog. ${escapeHtml(availability.message || "Try again.")}</p>`;
  return "";
}

function footerMarkup(state, availability, optional) {
  const busy =
    state.loading ||
    state.saving ||
    state.applying ||
    optional.busy ||
    availability.status === "checking";
  const disabled = busy ? "disabled" : "";
  if (state.step === (optional.readyStep ?? 4)) {
    const action =
      state.finishAttempted && state.activation?.status === "ready"
        ? "check"
        : "apply";
    const label = state.applying
      ? "Applying…"
      : action === "check"
        ? "Start chatting"
        : state.finishAttempted
          ? "Try again"
          : "Finish setup";
    const back =
      action === "check"
        ? "<span></span>"
        : `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="back" ${disabled}>Back</button>`;
    return `${back}<button type="button" class="runtime-setup-action" data-runtime-setup-action="${action}" ${disabled}>${label}</button>`;
  }
  if (state.step === optional.tablesStep)
    return `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="back" ${disabled}>Back</button>
      <div class="runtime-setup-footer-actions">
        <button type="button" class="runtime-setup-secondary" data-runtime-setup-action="skip-tables" ${disabled}>Skip for now</button>
        <button type="submit" class="runtime-setup-action" ${busy || !optional.canContinue ? "disabled" : ""}>${escapeHtml(optional.primaryLabel)}</button>
      </div>`;
  if (state.step === 2)
    return `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="back" ${disabled}>Back</button><div class="runtime-setup-footer-actions"><button type="button" class="runtime-setup-secondary" data-runtime-setup-action="skip-embedding" ${disabled}>Skip for now</button><button type="submit" class="runtime-setup-action" ${busy || !optional.canContinue ? "disabled" : ""}>${optional.busy ? "Checking…" : optional.primaryLabel}</button></div>`;
  if (state.step === 3)
    return optional.pluginFooter({ disabled: busy, hasComputerStep: optional.hasComputerStep });
  if (state.step === 4 && optional.hasComputerStep) {
    const skip = optional.nativeWindowsAccess || optional.unpairedComputer
      ? "" : '<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="skip-computer">Skip for now</button>';
    return `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="back">Back</button><div class="runtime-setup-footer-actions">${skip}<button type="submit" class="runtime-setup-action" ${!optional.canContinue ? "disabled" : ""}>Continue</button></div>`;
  }
  const secondary =
    state.step === 1 && canEditSetupConnection(state)
      ? `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="back" ${disabled}>Back</button>`
      : `<button type="button" class="runtime-setup-secondary" data-runtime-setup-action="check" ${disabled}>${availability.status === "checking" ? "Checking…" : "Check existing setup"}</button>`;
  if (state.loadFailed)
    return `${secondary}<button type="button" class="runtime-setup-action" data-runtime-setup-action="reload" ${disabled}>Try again</button>`;
  const nextDisabled = busy || (state.step === 0 && !state.provider) || (state.step === 1 && needsSetupRoute(state));
  return `${secondary}<button type="submit" class="runtime-setup-action" ${nextDisabled ? "disabled" : ""}>${state.saving ? "Saving…" : state.step === 0 ? "Continue" : setupConnectionSubmitLabel(state)}</button>`;
}

export function renderRuntimeSetup(state, availability, optional = {}) {
  const titles = [
    "Connect your first model",
    "Connection details",
    "Set up long-term memory",
    optional.pluginReview ? "Review your plugins" : "Choose your plugins",
    state.finishAttempted && state.activation?.status === "ready"
      ? "You're ready"
      : "Ready to finish",
  ];
  const descriptions = [
    "Choose where your model runs.",
    connectionStepDescription(state),
    "Optional. Find memories by meaning without changing your chat model. You can also set this up later in Memory → Setup.",
    optional.pluginReview
      ? "Review your choices before continuing. You can change them later in Settings."
      : "Choose what your agent can use. You can change these choices later in Settings.",
    "",
  ];
  const steps = [...STEP_LABELS];
  if (optional.hasComputerStep) {
    steps.splice(4, 0, "Computer");
    titles.splice(4, 0, optional.nativeWindowsAccess ? "Your Windows computer" : "Set up computer access");
    let description = "Optional. Use applications on your computer, or set up access later in Settings.";
    if (optional.nativeWindowsAccess) description = "";
    if (optional.unpairedComputer) description = "Connect now or continue without pairing. You can connect later from Home.";
    descriptions.splice(4, 0, description);
  }
  if (optional.tablesStep >= 0) {
    steps.splice(optional.tablesStep, 0, "Tables");
    titles.splice(optional.tablesStep, 0, "Tables access");
    descriptions.splice(optional.tablesStep, 0, "Choose whether models can work with your lists and records. You can personalize Agent Notes after setup.");
  }
  const content =
    state.step === 0
      ? renderProviderChoices({ ...state, showProviderIcons: true })
      : state.step === 1
        ? renderConnectionFields(state) + renderSetupRoute(state) +
          (optional.tablesStep >= 0 ? `<div data-setup-profile-tables ${needsSetupRoute(state) ? "hidden" : ""}>${renderProfileTables(state)}</div>` : "")
        : state.step === (optional.readyStep ?? 4)
          ? readyMarkup(state, optional)
          : state.step === optional.tablesStep ? optional.content + renderProfileAccessNotice(state) : optional.content;
  const busy = state.loading || state.saving || state.applying || optional.busy;
  return renderWizardShell({
    steps,
    step: state.step,
    title: titles[state.step],
    description: descriptions[state.step],
    busy,
    panelClass: state.step === 3 ? "model-setup-wizard runtime-setup-panel--plugins" : "model-setup-wizard",
    content: `${content}${statusMarkup(state, availability)}`,
    footer: footerMarkup(state, availability, optional),
  });
}
