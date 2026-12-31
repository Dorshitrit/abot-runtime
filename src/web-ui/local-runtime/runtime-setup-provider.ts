import { supportsSetupExecutionPolicy } from "../../../scripts/runtime-setup-model-options.js";
import { isPromptCacheOptionEnabled, supportsPromptCacheBoundary } from "../../model-gateway/policy/prompt-cache-policy.js";
import { modelProviderCredentialEnvironment } from "../../model-gateway/providers/setup-descriptors.js";
import { readSetupReasoningSummary } from "../../model-gateway/providers/openai/setup-reasoning-summary.js";
import { chatGptSetupMetadata } from "./chatgpt-setup-binding.js";
import { requiresProviderCredential } from "./runtime-setup-auth.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DEFAULT_REQUEST_EXECUTION_POLICY_ID } from "../../runtime/config/model-execution-policy.js";
import { buildRuntimeModelConfiguration } from "../../runtime/config/builders.js";
import type { InspectedRuntimeConfigFile } from "../../runtime/config/loader.js";
import { parseRequestRunnerConfig } from "../../runtime/config/runner/versioned-config.js";
import { isRecord } from "../../runtime/config/utils.js";
import { readRuntimeSetupCredential } from "./runtime-setup-credentials.js";

function configuredSetupBaseUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password) return undefined;
    return url.origin;
  } catch {
    return undefined;
  }
}

/** Setup inspects saved files without replacing the running owner's cached runner. */
export function readConfiguredSetupRunner(source: InspectedRuntimeConfigFile) {
  const ref = isRecord(source.config.requestRunner)
    ? source.config.requestRunner.configRef
    : undefined;
  if (typeof ref !== "string" || !ref.trim()) return undefined;
  const path = resolve(dirname(source.path), ref.trim());
  return parseRequestRunnerConfig(JSON.parse(readFileSync(path, "utf8")), path);
}

export function configuredSetupModel(source: InspectedRuntimeConfigFile) {
  if (!source.exists) return undefined;
  const { modelPolicy: policy, executionPolicies } = buildRuntimeModelConfiguration(source.config, {
    mainConfigPath: source.path,
  });
  const defaultId =
    readConfiguredSetupRunner(source)?.models.defaults.profileId ??
    policy?.defaults?.profileId;
  const profileId = defaultId || Object.keys(policy?.profiles ?? {})[0];
  if (!profileId) return undefined;
  const profile = policy?.profiles?.[profileId];
  if (!profile?.provider || !profile.model) return undefined;
  const provider = policy?.providers?.[profile.provider];
  if (!provider) return undefined;
  const apiKeyEnv = provider.apiKeyEnv?.trim() || modelProviderCredentialEnvironment(provider.type);
  const reasoningSummary = readSetupReasoningSummary(provider.type, profile.options);
  const execution = executionPolicies?.[profileId];
  const executionPolicy = supportsSetupExecutionPolicy(provider.type) ? execution?.policy : undefined;
  return {
    profileId,
    provider: provider.type,
    model: profile.model,
    ...(executionPolicy ? { executionPolicy } : {}),
    effectiveExecutionPolicy: execution?.policy ?? DEFAULT_REQUEST_EXECUTION_POLICY_ID,
    ...(execution?.tables ? { tablesAccess: execution.tables } : {}),
    contextWindowTokens: profile.contextWindowTokens,
    supportsThinking: profile.supportsThinking,
    ...(supportsPromptCacheBoundary(provider.type) && isPromptCacheOptionEnabled(profile.options ?? {}) ? { promptCache: true } : {}),
    ...(reasoningSummary !== undefined ? { reasoningSummary } : {}),
    reasoningBudget: profile.generation?.reasoningBudget,
    requiresApiKey: requiresProviderCredential(provider),
    ...chatGptSetupMetadata(provider),
    apiKeyEnv,
    baseUrl: configuredSetupBaseUrl(provider.baseUrl),
  };
}

export function requiresConfiguredCredential(
  source: InspectedRuntimeConfigFile,
  rootDir: string,
): boolean {
  const model = configuredSetupModel(source);
  if (!model?.requiresApiKey) return false;
  return !readRuntimeSetupCredential(rootDir, model.apiKeyEnv);
}
