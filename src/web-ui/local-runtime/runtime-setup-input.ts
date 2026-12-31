import { isModelTableAccess, type RuntimeModelExecutionPolicy } from "../../runtime/config/model-execution-policy.js";
import { isWebSetupProvider, webSetupProviderChoiceMessage, type WebSetupProvider } from "./setup-provider-choice.js";
import { modelProviderCredentialEnvironment, requireSupportedSetupModel } from "../../model-gateway/providers/setup-descriptors.js";
import { readSetupChatGptAccountRef } from "./chatgpt-setup-binding.js";
import {
  parseBaseUrl,
  parseContextWindowTokens,
} from "../../../scripts/runtime-setup-files.js";

import { requireSetupPromptCacheProvider } from "../../../scripts/runtime-setup-prompt-cache.js";
import { requireSetupReasoningSummaryProvider } from "../../model-gateway/providers/openai/setup-reasoning-summary.js";
import { parseSetupModelOptions, SetupExecutionPolicyError, type SetupModelOptions } from "../../../scripts/runtime-setup-model-options.js";
import { defaultProviderAddress, supportsProviderAddress } from "../../../scripts/runtime-setup-provider-options.js";

export class RuntimeSetupError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
  }
}

export type RuntimeSetupInput = SetupModelOptions & Readonly<{
  provider: WebSetupProvider;
  accountRef?: string;
  model: string;
  contextWindowTokens?: number;
  tablesAccess?: RuntimeModelExecutionPolicy["tables"] | "default";
  baseUrl?: string;
  apiKey?: string;
  deferActivation?: boolean;
  connectionRevision?: string;
}>;

export type RuntimeSetupActivation = Readonly<{
  status: "ready" | "restart_required";
  message?: string;
}>;

function readSetupString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isUsableModelIdentifier(model: string): boolean {
  if (!model) return false;
  if (model.length > 256) return false;
  return !/[\u0000-\u0020\u007f]/u.test(model);
}

export function isSetupConnectionRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9-]{36}$/u.test(value);
}

function isSafeCredential(value: string): boolean {
  if (value.length > 4096) return false;
  return !/[\u0000-\u0020\u007f'"`]/u.test(value);
}

export function parseRuntimeSetupInput(
  body: Record<string, unknown> | null,
): RuntimeSetupInput {
  if (
    body?.deferActivation !== undefined &&
    typeof body.deferActivation !== "boolean"
  ) {
    throw new RuntimeSetupError(
      "invalid_setup_activation",
      "The deferred activation option must be true or false.",
    );
  }
  const connectionRevision = readSetupString(body?.connectionRevision);
  if (
    body?.connectionRevision !== undefined &&
    !isSetupConnectionRevision(connectionRevision)
  )
    throw new RuntimeSetupError(
      "invalid_setup_revision",
      "Refresh setup before editing the connection.",
    );
  let contextWindowTokens: number | undefined;
  try {
    contextWindowTokens = parseContextWindowTokens(body?.contextWindowTokens);
  } catch {
    throw new RuntimeSetupError(
      "invalid_context_window",
      "Context window must be a positive whole number of tokens.",
    );
  }
  const tablesAccess = body?.tablesAccess;
  if (tablesAccess !== undefined && tablesAccess !== "default" && !isModelTableAccess(tablesAccess))
    throw new RuntimeSetupError("invalid_setup_tables_access", "Choose enabled, disabled or default for Tables access.");
  const provider = readSetupString(body?.provider);
  let modelOptions: SetupModelOptions;
  try {
    modelOptions = parseSetupModelOptions(body ?? {}, provider);
  } catch (error) {
    if (error instanceof SetupExecutionPolicyError)
      throw new RuntimeSetupError("invalid_setup_execution_policy", error.message);
    throw new RuntimeSetupError("invalid_setup_reasoning", (error as Error).message);
  }
  if (!isWebSetupProvider(provider)) {
    throw new RuntimeSetupError(
      "invalid_setup_provider",
      webSetupProviderChoiceMessage(),
    );
  }
  try { requireSetupPromptCacheProvider(provider, modelOptions.promptCache); } catch (error) {
    throw new RuntimeSetupError("invalid_setup_prompt_cache", (error as Error).message);
  }
  try { requireSetupReasoningSummaryProvider(provider, modelOptions.reasoningSummary); } catch (error) {
    throw new RuntimeSetupError("invalid_setup_reasoning_summary", (error as Error).message);
  }
  let accountRef: string | undefined;
  try {
    accountRef = readSetupChatGptAccountRef(provider, body?.accountRef, { apiKey: body?.apiKey, baseUrl: body?.baseUrl });
  } catch (error) {
    throw new RuntimeSetupError("invalid_setup_account", (error as Error).message);
  }
  if (modelOptions.reasoningBudget && provider !== "llamacpp")
    throw new RuntimeSetupError("invalid_setup_reasoning", "A token reasoning budget requires llama.cpp.");
  const model = readSetupString(body?.model);
  if (!isUsableModelIdentifier(model)) {
    throw new RuntimeSetupError(
      "invalid_setup_model",
      "Enter a model ID without spaces or control characters.",
    );
  }
  try { requireSupportedSetupModel(provider, model); } catch (error) {
    throw new RuntimeSetupError("invalid_setup_model", (error as Error).message);
  }
  const apiKey = readSetupString(body?.apiKey);
  if (!isSafeCredential(apiKey)) {
    throw new RuntimeSetupError(
      "invalid_setup_credential",
      "The API key contains unsupported characters.",
    );
  }
  if (provider === "ollama" && apiKey) {
    throw new RuntimeSetupError(
      "unexpected_setup_credential",
      "Ollama setup does not use an OpenAI API key.",
    );
  }
  const requestedBaseUrl = readSetupString(body?.baseUrl);
  if (modelProviderCredentialEnvironment(provider) && requestedBaseUrl) {
    throw new RuntimeSetupError(
      "unexpected_setup_base_url",
      "A custom address is available for Ollama or llama.cpp.",
    );
  }
  let baseUrl: string | undefined;
  if (supportsProviderAddress(provider)) {
    try {
      baseUrl = parseBaseUrl(requestedBaseUrl || defaultProviderAddress(provider)!);
    } catch {
      throw new RuntimeSetupError(
        "invalid_setup_base_url",
        "Enter an HTTP or HTTPS origin without a path or credentials.",
      );
    }
  }
  return {
    ...modelOptions,
    ...(tablesAccess !== undefined ? { tablesAccess } : {}),
    provider,
    ...(accountRef ? { accountRef } : {}),
    model,
    ...(contextWindowTokens !== undefined ? { contextWindowTokens } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(body?.deferActivation === true ? { deferActivation: true } : {}),
    ...(connectionRevision ? { connectionRevision } : {}),
  };
}
