import { listModelProviderSetupDescriptors } from "../../model-gateway/providers/setup-descriptors.js";
import { hasRuntimeSetupCredential } from "./runtime-setup-credentials.js";

type SavedSetupModel = Readonly<{ provider?: string; apiKeyEnv?: string }>;

/** One onboarding choice per provider that authenticates with a fixed API key. */
export async function apiKeySetupProviders(rootDir: string, savedModel: SavedSetupModel | undefined) {
  const descriptors = listModelProviderSetupDescriptors().filter((descriptor) => descriptor.credentialEnvironment !== undefined);
  return Promise.all(descriptors.map(async (descriptor) => {
    // A saved connection may bind its own environment name; otherwise the provider's default applies.
    const savedEnvironment = savedModel?.provider === descriptor.type ? savedModel.apiKeyEnv : undefined;
    return {
      id: descriptor.type,
      label: descriptor.label,
      requiresApiKey: true,
      credentialConfigured: await hasRuntimeSetupCredential(rootDir, savedEnvironment ?? descriptor.credentialEnvironment),
    };
  }));
}
