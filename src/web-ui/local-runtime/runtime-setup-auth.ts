import { isolatedProviderCredentialName } from "./provider-credential-identity.js";
import { isRecord } from "../../runtime/config/utils.js";
import { modelProviderCredentialEnvironment } from "../../model-gateway/providers/setup-descriptors.js";

export function resolveRuntimeSetupCredentialEnvironment(
  provider: string,
  savedProvider: unknown,
  apiKey?: string,
): string | undefined {
  if (provider === "ollama" || provider === "openai-chatgpt") return undefined;
  if (isRecord(savedProvider) && typeof savedProvider.apiKeyEnv === "string")
    return savedProvider.apiKeyEnv;
  const providerEnvironment = modelProviderCredentialEnvironment(provider);
  if (providerEnvironment) return providerEnvironment;
  if (provider === "llamacpp" && apiKey)
    return isolatedProviderCredentialName(provider);
  return undefined;
}

export function requiresProviderCredential(provider: unknown): boolean {
  if (!isRecord(provider)) return false;
  if (typeof provider.type === "string" && modelProviderCredentialEnvironment(provider.type)) return true;
  return provider.type === "llamacpp" && typeof provider.apiKeyEnv === "string";
}
