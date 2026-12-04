import {
  getModelProviderSetupDescriptor,
  listModelProviderSetupDescriptors,
} from "../../model-gateway/providers/setup-descriptors.js";

/** Provider choices supported by the local Web setup workflows. */
export type WebSetupProvider =
  | "openai"
  | "openai-chatgpt"
  | "ollama"
  | "llamacpp"
  | "anthropic";

/** Every provider with a setup descriptor can be configured from the Web UI. */
export function isWebSetupProvider(value: string): value is WebSetupProvider {
  return getModelProviderSetupDescriptor(value) !== undefined;
}

export function webSetupProviderChoiceMessage(): string {
  const labels = listModelProviderSetupDescriptors().map(({ label }) => label);
  return `Choose one of the supported providers: ${labels.join(", ")}.`;
}
