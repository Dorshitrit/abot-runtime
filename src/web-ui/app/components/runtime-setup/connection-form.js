import { renderSetupPromptCacheField, setupPromptCacheInput } from "./prompt-cache-fields.js";
import { renderSetupReasoningSummaryField, setupReasoningSummaryInput } from "./reasoning-summary-fields.js";
import { providerOptions, selectedOption } from "./provider-selection.js";
import { renderProviderIcon } from "../model-provider-icon.js";
import { renderConnectionInspection } from "./connection-inspection.js";
import { renderSetupReasoningFields, validateSetupReasoningFields } from "./reasoning-fields.js";
import { escapeAttribute, escapeHtml, textOf } from "../../lib/text-format.js";
import { validateContextWindowTokens } from "./context-window.js";
import { canEditSetupConnection } from "./connection-state.js";
import { discoversProviderModels, modelProviderLabel, usesProviderApiKey } from "../../lib/model-provider-traits.js";
import {
  validateRuntimeSetupBaseUrl,
  validateRuntimeSetupModelId,
} from "./validation.js";

function renderProviderGroup(state, providers, title = "") {
  const options = providers
    .map((provider) => {
      const type = provider.type || provider.id.replace(/^new:/, "");
      const description = provider.description ?? (type === "openai-chatgpt"
        ? "Use your ChatGPT plan"
        : usesProviderApiKey(type)
          ? "A hosted model using your API key"
          : "A model on your computer or server");
      return `<label class="runtime-provider-option">
        <input type="radio" name="runtimeSetupProvider" value="${escapeAttribute(provider.id)}" data-runtime-setup-field="provider" ${selectedOption(state) === provider.id ? "checked" : ""} />
        ${state.showProviderIcons ? renderProviderIcon(type) : ""}
        <span class="runtime-provider-copy"><strong>${escapeHtml(provider.label)}</strong>${description ? `<small>${escapeHtml(description)}</small>` : ""}</span>
      </label>`;
    })
    .join("");
  return `<div class="runtime-provider-options"${title ? ` role="group" aria-label="${escapeAttribute(title)}"` : ""}>
    ${title ? `<h4>${escapeHtml(title)}</h4>` : ""}${options}
  </div>`;
}

export function renderProviderChoices(state) {
  const grouped = state.savedProviders?.length && state.providers.length;
  return `<fieldset class="runtime-provider-fieldset"><legend class="sr-only">Choose a provider</legend>
    ${state.savedProviders?.length ? renderProviderGroup(state, state.savedProviders, grouped ? "Saved connections" : "") : ""}
    ${state.providers.length ? renderProviderGroup(state, providerOptions(state), grouped ? "New connection" : "") : ""}
  </fieldset>`;
}

export function renderConnectionField({
  field,
  label,
  type = "text",
  value = "",
  placeholder = "",
  help = "",
  error = "",
  required = true,
  readonly = false,
  min = "",
  step = "",
  idPrefix = "runtimeSetup",
}) {
  return `<label class="runtime-setup-field"><span>${label}</span>
    <input type="${type}" data-runtime-setup-field="${field}" value="${escapeAttribute(value)}" placeholder="${escapeAttribute(placeholder)}" autocomplete="${type === "password" ? "new-password" : "off"}" spellcheck="false" ${min ? `min="${escapeAttribute(min)}"` : ""} ${step ? `step="${escapeAttribute(step)}"` : ""} ${required ? "required" : ""} ${readonly ? "readonly" : ""} ${error ? 'aria-invalid="true"' : ""} aria-describedby="${idPrefix}Help-${field}${error ? ` ${idPrefix}Error-${field}` : ""}" />
    <small id="${idPrefix}Help-${field}">${help}</small>
    ${error ? `<small id="${idPrefix}Error-${field}" class="runtime-setup-feedback error" role="alert">${escapeHtml(error)}</small>` : ""}
  </label>`;
}

export function renderConnectionFields(state) {
  const selectedProvider = state.providers.find(
    (provider) => provider.id === state.provider,
  );
  const credentialConfigured = selectedProvider?.credentialConfigured === true;
  const providerType = state.providerType || state.provider;
  const idPrefix = state.idPrefix || "runtimeSetup";
  const model =
    renderConnectionField({
      idPrefix,
      field: "model-id",
      label: "Model ID",
      value: state.modelId,
      placeholder: "Exact model name",
      readonly: !canEditSetupConnection(state),
      help: modelIdHelp(providerType),
    }) +
    renderConnectionField({
      idPrefix,
      field: "context-window",
      label: "Context window (tokens)",
      type: "number",
      value: state.contextWindowTokens,
      min: state.contextWindowFeedback?.minimumTokens || "1",
      error: state.contextWindowFeedback?.message,
      step: "1",
      readonly: !canEditSetupConnection(state),
      help: providerType === "openai"
        ? "Check your model’s context limit. ABot suggests up to 256,000 tokens and lowers the suggestion for known smaller windows."
        : "Use a value supported by your model. Larger windows need more memory on local servers. You can change this later in Models.",
    });
  const reasoning = renderSetupReasoningFields(state, !canEditSetupConnection(state)) + renderSetupPromptCacheField(state, !canEditSetupConnection(state)) + renderSetupReasoningSummaryField(state, !canEditSetupConnection(state));
  if (providerType === "openai-chatgpt") return '<div data-chatgpt-connection></div>' + model + reasoning;
  if (providerType === "llamacpp") {
    const address = state.existingProvider ? "" : renderConnectionField({
      idPrefix, field: "llamacpp-base-url", label: "llama.cpp address", type: "url",
      value: state.baseUrl, readonly: !canEditSetupConnection(state),
      placeholder: "http://127.0.0.1:8080",
      help: "Start llama-server separately. Use the origin reachable from the computer running ABot.",
    });
    const preservesExistingNoKeyConnection = state.existingProvider && selectedProvider?.requiresApiKey !== true;
    const keepsConfiguredCredential = credentialConfigured && state.allowCredentialReplacement === false;
    const key = preservesExistingNoKeyConnection || keepsConfiguredCredential ? "" : renderConnectionField({
      idPrefix, field: "api-key", label: "API key (if your server requires one)", type: "password",
      required: selectedProvider?.requiresApiKey === true && !credentialConfigured,
      placeholder: credentialConfigured ? "Leave blank to keep your saved key" : "Optional server API key",
      help: "Leave empty for a server without authentication. If you go back to the provider list, re-enter your key before saving.",
    });
    const managedSlot = !state.existingProvider && canEditSetupConnection(state)
      ? '<div data-managed-llama-slot></div>' : "";
    const manual = address + key + renderConnectionInspection(state) + model;
    return managedSlot + `<fieldset data-local-manual aria-label="Server connection">${manual}</fieldset>` + reasoning;
  }
  if (providerType === "ollama") {
    if (state.existingProvider) return renderConnectionInspection(state) + model + reasoning;
    return (
      renderConnectionField({
        idPrefix,
        field: "ollama-base-url",
        label: "Ollama address",
        type: "url",
        value: state.baseUrl,
        readonly: !canEditSetupConnection(state),
        placeholder: "http://127.0.0.1:11434",
        help: "Use the address reachable from the computer running ABot.",
      }) + renderConnectionInspection(state) + model + reasoning
    );
  }
  const discovery = discoversProviderModels(providerType) ? renderConnectionInspection(state) : "";
  if (credentialConfigured && state.allowCredentialReplacement === false)
    return model + discovery + reasoning;
  return (
    model +
    renderConnectionField({
      idPrefix,
      field: "api-key",
      label: credentialConfigured ? "API key (optional)" : "API key",
      type: "password",
      required: !credentialConfigured,
      placeholder: credentialConfigured
        ? "Leave blank to keep your saved key"
        : `Enter your ${modelProviderLabel(providerType)} API key`,
      help: "Saved privately on the ABot server. Never stored in this browser.",
    }) + discovery + reasoning
  );
}

function modelIdHelp(providerType) {
  if (providerType === "ollama")
    return "Choose a discovered model or enter its ID. Saving does not run the model.";
  if (providerType === "llamacpp") return "Check the connection to choose a model, or enter its ID manually.";
  if (discoversProviderModels(providerType))
    return "Enter a model ID, or use Discover models to list the models your API key can use.";
  return "Enter the model name provided by your service.";
}

export function clearConnectionSecret(container) {
  const input = container.querySelector('[data-runtime-setup-field="api-key"]');
  if (input) input.value = "";
}

export function readConnectionSecret(container) {
  return textOf(
    container.querySelector('[data-runtime-setup-field="api-key"]')?.value,
  ).trim();
}

export function validateConnectionFields({
  modelId,
  contextWindowTokens,
  providerType,
  baseUrl,
  existingProvider = false,
  supportsThinking, reasoningBudgetMode, reasoningBudgetTokens, promptCache, reasoningSummary,
}) {
  const model = validateRuntimeSetupModelId(modelId);
  if (!model.valid)
    return { valid: false, field: "model-id", message: model.message };
  const context = validateContextWindowTokens(contextWindowTokens);
  if (!context.valid) return context;
  const input = { model: model.value, contextWindowTokens: context.value };
  if (["ollama", "llamacpp"].includes(providerType) && !existingProvider) {
    const address = validateRuntimeSetupBaseUrl(baseUrl);
    if (!address.valid)
      return {
        valid: false,
        field: providerType + "-base-url",
        message: address.message,
      };
    input.baseUrl = address.value;
  }
  const reasoning = validateSetupReasoningFields({ providerType, supportsThinking, reasoningBudgetMode, reasoningBudgetTokens });
  if (!reasoning.valid) return reasoning;
  return { valid: true, input: { ...input, ...reasoning.input, ...setupPromptCacheInput(providerType, promptCache), ...setupReasoningSummaryInput(providerType, reasoningSummary) } };
}

export function showConnectionFieldError(
  container,
  field,
  messageId = "runtimeSetupError",
  idPrefix = "runtimeSetup",
) {
  const input = container.querySelector(
    `[data-runtime-setup-field="${field}"]`,
  );
  input?.setAttribute?.("aria-invalid", "true");
  input?.setAttribute?.(
    "aria-describedby",
    `${idPrefix}Help-${field} ${messageId}`,
  );
  input?.focus?.();
}
