import type { createRuntimeWebClient } from "../services/runtime-web-client.js";
import type { ChatgptAccountRequests } from "../services/runtime-web-client/chatgpt-accounts.js";
import type { ManagedLlamaClient, ManagedLlamaServerClient } from "../services/runtime-web-client/managed-llama.js";
import type { TableRequests } from "../services/runtime-web-client/tables.js";
import type { RequestExecutionPolicyId } from "../../../shared/request-execution-policy.js";
import type { ModelReasoningBudget } from "../../../shared/model-reasoning.js";
import type { SetupEmbeddingInput } from "../../local-runtime/setup-embedding-input.js";

export type RuntimeSetupValidation = Readonly<{
  valid: boolean;
  value: string;
  message: string;
}>;
export type RuntimeSetupCommands = Readonly<{
  "ollama-pull": string;
  setup: string;
  "model-gateway": string;
  "web-ui": string;
}>;
export type RuntimeSetupProvider = Readonly<{
  id: "openai" | "openai-chatgpt" | "ollama" | "llamacpp" | "anthropic";
  label: string;
  requiresApiKey: boolean;
  credentialConfigured: boolean;
}>;
export type RuntimeSetupSnapshot = Readonly<{
  status: "required" | "ready";
  providers: readonly RuntimeSetupProvider[];
  configExists: boolean;
  recovery?: "configuration" | "configuration_file";
  message?: string;
  defaultContextWindowTokens: number;
  editableConnection?: { revision: string };
  recoveryTablesAccess?: "disabled";
  existingModel?: {
    profileId?: string;
    provider: "openai" | "openai-chatgpt" | "ollama" | "llamacpp" | "anthropic";
    accountRef?: string;
    model: string;
    executionPolicy?: RequestExecutionPolicyId;
    effectiveExecutionPolicy?: RequestExecutionPolicyId;
    tablesAccess?: "enabled" | "disabled";
    contextWindowTokens?: number;
    supportsThinking?: boolean;
    promptCache?: boolean;
    reasoningSummary?: "auto" | "concise" | "detailed" | null;
    reasoningBudget?: ModelReasoningBudget;
    baseUrl?: string;
  };
}>;
export type RuntimeSetupInput = {
  managedLlama?: true;
  managedLlamaRevision?: string;
  provider: "openai" | "openai-chatgpt" | "ollama" | "llamacpp" | "anthropic";
  model: string;
  executionPolicy?: RequestExecutionPolicyId;
  tablesAccess?: "enabled" | "disabled" | "default";
  contextWindowTokens?: number;
  supportsThinking?: boolean;
  promptCache?: boolean;
  reasoningSummary?: "auto" | "concise" | "detailed" | null;
  reasoningBudget?: ModelReasoningBudget;
  baseUrl?: string;
  apiKey?: string;
  accountRef?: string;
  deferActivation?: boolean;
  connectionRevision?: string;
};
export type RuntimeSetupResponse = {
  setup: RuntimeSetupSnapshot;
  activation: { status: "ready" | "restart_required"; message?: string };
  embeddingInvalidated?: boolean;
};
export interface RuntimeSetupGuideDependencies {
  readonly container: HTMLElement;
  readonly chatgptClient?: ChatgptAccountRequests;
  readonly tablesClient?: Pick<TableRequests, "supportsTables" | "getTableAccess" | "setTableAccess" | "queryTables" | "changeTables">;
  readonly managedLlamaClient?: ManagedLlamaClient & Partial<ManagedLlamaServerClient>;
  readonly conversationRegion: HTMLElement;
  readonly inspectConnection?: (input: Record<string, unknown>) => Promise<{ connection: { models: readonly string[] } }>;
  onFirstModelReady?(environmentId: string): Promise<boolean> | undefined;
  readonly loadSetup: () => Promise<{ setup: RuntimeSetupSnapshot }>;
  readonly applySetup: () => Promise<{
    activation: RuntimeSetupResponse["activation"];
  }>;
  readonly saveSetup: (
    input: RuntimeSetupInput,
  ) => Promise<RuntimeSetupResponse>;
  readonly loadEmbeddingStatus: () => Promise<Record<string, unknown>>;
  readonly discoverEmbeddingModels: (
    providerId: string,
  ) => Promise<Record<string, unknown>>;
  readonly saveEmbedding: (
    input: SetupEmbeddingInput,
  ) => Promise<Record<string, unknown>>;
  readonly toolSandboxClient?: Pick<ReturnType<typeof createRuntimeWebClient>, "loadConfigDashboard" | "saveConfigFile"> &
    Partial<Pick<ReturnType<typeof createRuntimeWebClient>, "getToolSandboxPreparation" | "getToolSandboxHost" | "prepareToolSandboxHost" | "updateToolSandboxHost">>;
  readonly loadPlugins: () => Promise<Record<string, unknown>>;
  readonly setPlugin: (input: {
    pluginId: string;
    capabilityId?: string;
    enabled: boolean;
  }, setupRevision?: string) => Promise<Record<string, unknown>>;
  readonly getEnvironmentId?: () => string;
  readonly loadHostConnection?: () => Promise<Record<string, unknown>>;
  readonly connectLocalHost?: () => Promise<Record<string, unknown>>;
  readonly createHostPairing?: () => Promise<Record<string, unknown>>;
  readonly requestHostStoreConnection?: () => Promise<Record<string, unknown>>;
  readonly requestHostPermissions?: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly downloadHostSetup?: (
    platform: "windows" | "macos" | "linux",
  ) => Promise<Record<string, unknown>>;
  readonly revokeHostConnection?: () => Promise<Record<string, unknown>>;
  readonly openConfiguration?: () => void;
}
export declare function validateRuntimeSetupModelId(
  value: unknown,
): RuntimeSetupValidation;
export declare function validateRuntimeSetupBaseUrl(
  value: unknown,
): RuntimeSetupValidation;
export declare function buildRuntimeSetupCommands(
  provider: unknown,
  modelId: unknown,
  ollamaBaseUrl?: unknown,
  setupCommandMode?: "source" | "package",
): RuntimeSetupCommands;
export declare function createRuntimeSetupGuide(
  options: RuntimeSetupGuideDependencies,
): {
  bind(options?: {
    onCheckAgain?: () => void | Promise<void>;
    onApplied?: () => void | Promise<void>;
  }): void;
  clearSecret(): void;
  dispose(): void;
  focusAction(): void;
  render(setup: Record<string, unknown>): void;
};
