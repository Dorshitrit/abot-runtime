import { requireConnectedChatGptSetupAccount } from "./chatgpt-setup-binding.js";
import { requiresProviderCredential } from "./runtime-setup-auth.js";
import { RuntimeSetupError } from "./runtime-setup-input.js";
import {
  hasProviderCredentialBinding,
  isolatedProviderCredentialName,
} from "./provider-credential-identity.js";
import { buildProviderConfig } from "../../../scripts/runtime-setup-files.js";
import { isRecord } from "../../runtime/config/utils.js";
import {
  readRuntimeSetupCredential,
  assertRuntimeSetupCredentialFile,
  persistRuntimeSetupCredentials,
} from "./runtime-setup-credentials.js";
import {
  ModelSetupError,
  type ModelSetupInput,
  type NewModelProvider,
} from "./model-setup-input.js";
import type { ModelSetupOptions } from "./model-setup-catalog.js";
import { modelProviderCredentialEnvironment } from "../../model-gateway/providers/setup-descriptors.js";

export function buildNewModelProvider(selection: NewModelProvider, apiKey?: string) {
  const apiKeyEnv = selection.apiKeyEnv ??
    (selection.type === "llamacpp" && (apiKey || selection.useApiKey) ? isolatedProviderCredentialName(selection.id) : undefined);
  const config = buildProviderConfig(selection.type, selection.baseUrl, apiKeyEnv, selection.accountRef);
  // Each added API-key connection owns its key, so two connections never share one by accident.
  const needsIsolatedCredentialBinding = modelProviderCredentialEnvironment(selection.type) !== undefined;
  if (needsIsolatedCredentialBinding)
    config.apiKeyEnv = isolatedProviderCredentialName(selection.id);
  return { id: selection.id, config };
}

export function planModelProvider(
  providers: Record<string, unknown>,
  input: ModelSetupInput,
) {
  if (input.providerId !== undefined) {
    const provider = Object.hasOwn(providers, input.providerId)
      ? providers[input.providerId]
      : undefined;
    if (!isRecord(provider))
      throw new ModelSetupError(
        "model_provider_not_found",
        "The selected provider no longer exists. Refresh and choose a provider.",
        404,
      );
    return { id: input.providerId, config: provider };
  }
  const selection = input.newProvider;
  if (Object.hasOwn(providers, selection.id))
    throw new ModelSetupError(
      "model_provider_exists",
      "That provider ID already exists. Choose its saved connection or use another ID.",
      409,
    );
  const provider = buildNewModelProvider(selection, input.apiKey);
  const apiKeyEnv = provider.config.apiKeyEnv;
  const hasNewProviderCredentialCollision =
    typeof apiKeyEnv === "string" &&
    hasProviderCredentialBinding(providers, apiKeyEnv);
  if (hasNewProviderCredentialCollision)
    throw new ModelSetupError(
      "model_credential_conflict",
      "The new provider's credential name is already in use. Choose another provider ID.",
      409,
    );
  return provider;
}

export async function prepareModelCredential(
  options: ModelSetupOptions,
  provider: Record<string, unknown>,
  apiKey?: string,
) {
  try {
    await requireConnectedChatGptSetupAccount(provider);
  } catch (error) {
    throw new ModelSetupError("model_account_unavailable", (error as Error).message, 409);
  }
  const requiresApiKey = requiresProviderCredential(provider);
  if (!requiresApiKey) {
    if (apiKey)
      throw new ModelSetupError(
        "invalid_model_credential",
        "This connection does not have an API key binding.",
      );
    return undefined;
  }
  const apiKeyEnv =
    typeof provider.apiKeyEnv === "string"
      ? provider.apiKeyEnv
      : modelProviderCredentialEnvironment(String(provider.type)) ?? "OPENAI_API_KEY";
  await assertRuntimeSetupCredentialFile(options.rootDir);
  const savedKey = readRuntimeSetupCredential(options.rootDir, apiKeyEnv);
  if (savedKey && apiKey && savedKey !== apiKey)
    throw new ModelSetupError(
      "credential_already_configured",
      "That provider already has a saved API key. Its credential was preserved.",
      409,
    );
  if (!savedKey && !apiKey)
    throw new ModelSetupError(
      "model_credential_required",
      "Enter an API key for this connection.",
    );
  return { apiKeyEnv, ...(savedKey ? {} : { apiKey }) };
}

export async function saveModelCredential(
  options: ModelSetupOptions & { configPath: string },
  credential: Awaited<ReturnType<typeof prepareModelCredential>>,
): Promise<boolean> {
  if (!credential) return false;
  try {
    await persistRuntimeSetupCredentials({
      ...options,
      ...credential,
      preserveExistingCredential: true,
    });
  } catch (error) {
    if (error instanceof RuntimeSetupError)
      throw new ModelSetupError(error.code, error.message, error.statusCode);
    throw error;
  }
  return true;
}
