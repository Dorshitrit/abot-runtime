import { parseBaseUrl } from "../../../scripts/runtime-setup-files.js";
import { inspectLlamaCppConnection } from "../../model-gateway/providers/llamacpp/connection.js";
import { resolveConfiguredOllamaBaseUrl } from "../../model-gateway/providers/ollama/base-url.js";
import { inspectOllamaModelCatalog } from "../../model-gateway/providers/ollama/model-catalog.js";
import { DEFAULT_OLLAMA_URL } from "../../shared/constants.js";
import { inspectRuntimeConfigFileWithMeta } from "../../runtime/config/loader.js";
import { isRecord } from "../../runtime/config/utils.js";
import { RuntimeSetupError } from "./runtime-setup-input.js";
import { readRuntimeSetupCredential } from "./runtime-setup-credentials.js";
import { inspectAnthropicModelCatalog } from "../../model-gateway/providers/anthropic/model-catalog.js";
import { getModelProviderSetupDescriptor } from "../../model-gateway/providers/setup-descriptors.js";

type HostedModelCatalog = (options: { apiKey: string; baseUrl?: string; signal: AbortSignal }) => Promise<string[]>;

/** Providers that list their models with the entered key; each joins by registering its lister. */
const HOSTED_MODEL_CATALOGS: ReadonlyMap<string, HostedModelCatalog> = new Map([
  ["anthropic", inspectAnthropicModelCatalog],
]);

function inputText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function requiresSafeInspectionCredential(value: string): void {
  if (value.length <= 4096 && !/[\u0000-\u0020\u007f'"`]/u.test(value)) return;
  throw new RuntimeSetupError("invalid_connection_credential", "The API key contains unsupported characters.");
}

function supportsLocalConnectionInspection(provider: unknown): boolean {
  return provider === "llamacpp" || provider === "ollama";
}

async function inspectOllamaSetupConnection(baseUrl: string, signal: AbortSignal) {
  try {
    return { models: await inspectOllamaModelCatalog({ baseUrl, signal }) };
  } catch {
    throw new RuntimeSetupError("model_connection_unavailable", "Could not list Ollama models. Check its address and whether Ollama is running. You can save settings and check again later.", 502);
  }
}

/** Uses the typed key, or the key already saved for this connection; the key is never stored here. */
async function inspectHostedModelCatalog(
  rootDir: string,
  providerType: string,
  saved: Record<string, unknown> | undefined,
  suppliedKey: string,
  signal: AbortSignal,
) {
  const listModels = HOSTED_MODEL_CATALOGS.get(providerType)!;
  const savedEnvironment = typeof saved?.apiKeyEnv === "string" ? saved.apiKeyEnv : undefined;
  const environment = savedEnvironment ?? getModelProviderSetupDescriptor(providerType)?.credentialEnvironment;
  const apiKey = suppliedKey || (environment ? readRuntimeSetupCredential(rootDir, environment) ?? "" : "");
  if (!apiKey)
    throw new RuntimeSetupError("connection_credential_required", "Enter the API key to list this provider's models.");
  try {
    const baseUrl = typeof saved?.baseUrl === "string" ? saved.baseUrl : undefined;
    return { models: await listModels({ apiKey, ...(baseUrl ? { baseUrl } : {}), signal }) };
  } catch {
    throw new RuntimeSetupError("model_connection_unavailable", "Could not list this provider's models. Check the API key and try again. You can still save settings.", 502);
  }
}

/** Explicit inspection reads metadata only and never saves settings or invokes a model. */
export async function inspectModelSetupConnection(
  options: { rootDir: string; configPath?: string },
  body: Record<string, unknown>,
  signal: AbortSignal,
) {
  const source = inspectRuntimeConfigFileWithMeta(options.rootDir, options.configPath);
  const models = isRecord(source.config.models) ? source.config.models : {};
  const providers = isRecord(models.providers) ? models.providers : {};
  const providerId = inputText(body.providerId);
  const configured = providers[providerId || inputText(body.provider)];
  const saved = isRecord(configured) ? configured : undefined;
  const providerType = providerId ? saved?.type : body.provider;
  if (typeof providerType === "string" && HOSTED_MODEL_CATALOGS.has(providerType)) {
    const hostedKey = inputText(body.apiKey);
    requiresSafeInspectionCredential(hostedKey);
    return inspectHostedModelCatalog(options.rootDir, providerType, saved, hostedKey, signal);
  }
  if (!supportsLocalConnectionInspection(providerType))
    throw new RuntimeSetupError("unsupported_connection_inspection", "Connection inspection is available for Ollama and llama.cpp.");
  let baseUrl: string;
  try {
    if (providerId && providerType === "ollama") {
      const configuredUrl = saved?.baseUrl;
      if (configuredUrl !== undefined && typeof configuredUrl !== "string")
        throw new Error("invalid_saved_ollama_address");
      baseUrl = parseBaseUrl(
        resolveConfiguredOllamaBaseUrl(
          configuredUrl,
          process.env.OLLAMA_URL || DEFAULT_OLLAMA_URL,
        ),
      );
    } else {
      baseUrl = parseBaseUrl(inputText(providerId ? saved?.baseUrl : body.baseUrl));
    }
  } catch {
    throw new RuntimeSetupError("invalid_connection_address", "Enter an HTTP or HTTPS origin without a path or credentials.");
  }
  const suppliedKey = inputText(body.apiKey);
  requiresSafeInspectionCredential(suppliedKey);
  if (providerType === "ollama") return inspectOllamaSetupConnection(baseUrl, signal);
  const canReuseSavedCredential = saved?.type === "llamacpp" && saved.baseUrl === baseUrl;
  const apiKeyEnv = canReuseSavedCredential && typeof saved.apiKeyEnv === "string"
    ? saved.apiKeyEnv : undefined;
  const apiKey = suppliedKey || (apiKeyEnv ? readRuntimeSetupCredential(options.rootDir, apiKeyEnv) : "");
  if (apiKeyEnv && !apiKey)
    throw new RuntimeSetupError("connection_credential_required", "Enter the API key configured for this connection.");
  try {
    return await inspectLlamaCppConnection({ baseUrl, ...(apiKey ? { apiKey } : {}), signal });
  } catch {
    throw new RuntimeSetupError("model_connection_unavailable", "Could not inspect this llama.cpp server. Check its address, authentication and whether its model is loaded.", 502);
  }
}
