import { getModelProviderSetupDescriptor } from "../src/model-gateway/providers/setup-descriptors.js";

export function supportsProviderAddress(provider: string): boolean {
  return defaultProviderAddress(provider) !== undefined;
}

export function defaultProviderAddress(provider: string): string | undefined {
  return getModelProviderSetupDescriptor(provider)?.defaultAddress;
}

export function supportsProviderCredential(provider: string): boolean {
  const descriptor = getModelProviderSetupDescriptor(provider);
  return descriptor?.credentialEnvironment !== undefined || descriptor?.acceptsCustomCredentialEnvironment === true;
}

export function parseProviderCredentialEnvironment(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/u.test(value))
    return value;
  throw new Error("API key environment name must be a valid environment variable name.");
}
