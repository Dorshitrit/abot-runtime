import { SUPPORTED_ANTHROPIC_MODELS } from "./anthropic/supported-models.js";

/** Profile values setup writes for a provider unless the operator chose otherwise. */
export type ModelProviderSetupProfileDefaults = Readonly<{
  executionPolicy?: "execution-agent-v1";
  /** Compaction and raw-payload step timeout for hosted, slower-to-first-byte providers. */
  longStepTimeoutMs?: number;
  contextWindowTokens?: number;
  supportsThinking?: boolean;
  inputModalities?: readonly ("text" | "image")[];
}>;

/**
 * The facts setup needs about one provider type. Setup code (CLI and Web UI)
 * reads this table instead of comparing provider names, so a provider joins a
 * behavior by declaring it here.
 */
export type ModelProviderSetupDescriptor = Readonly<{
  type: string;
  label: string;
  /** The provider authenticates with one API key held in this environment variable. */
  credentialEnvironment?: string;
  /** The operator may name the environment variable that holds an optional key. */
  acceptsCustomCredentialEnvironment?: true;
  /** The operator supplies the server address; this is the suggested default. */
  defaultAddress?: string;
  /** Only these model ids can be configured; absent means any id. */
  supportedModels?: readonly string[];
  /** The provider can list its models with the entered credential, before anything is saved. */
  listsModelsWithCredential?: true;
  profileDefaults: ModelProviderSetupProfileDefaults;
}>;

const HOSTED_EXECUTION_AGENT_DEFAULTS = Object.freeze({
  executionPolicy: "execution-agent-v1",
  longStepTimeoutMs: 300_000,
} as const);

const DESCRIPTORS: readonly ModelProviderSetupDescriptor[] = Object.freeze([
  { type: "ollama", label: "Ollama", defaultAddress: "http://127.0.0.1:11434", profileDefaults: {} },
  { type: "llamacpp", label: "llama.cpp", defaultAddress: "http://127.0.0.1:8080",
    acceptsCustomCredentialEnvironment: true, profileDefaults: {} },
  { type: "openai", label: "OpenAI", credentialEnvironment: "OPENAI_API_KEY", profileDefaults: HOSTED_EXECUTION_AGENT_DEFAULTS },
  { type: "openai-chatgpt", label: "ChatGPT", profileDefaults: HOSTED_EXECUTION_AGENT_DEFAULTS },
  { type: "anthropic", label: "Anthropic", credentialEnvironment: "ANTHROPIC_API_KEY",
    supportedModels: SUPPORTED_ANTHROPIC_MODELS, listsModelsWithCredential: true,
    profileDefaults: {
      ...HOSTED_EXECUTION_AGENT_DEFAULTS,
      // The models accept far more, but every step is billed for the whole input until compaction.
      contextWindowTokens: 200_000,
      supportsThinking: true,
      inputModalities: ["text", "image"],
    } },
]);

const BY_TYPE: ReadonlyMap<string, ModelProviderSetupDescriptor> = new Map(
  DESCRIPTORS.map((descriptor) => [descriptor.type, descriptor]),
);

export function getModelProviderSetupDescriptor(type: string): ModelProviderSetupDescriptor | undefined {
  return BY_TYPE.get(type);
}

export function listModelProviderSetupDescriptors(): readonly ModelProviderSetupDescriptor[] {
  return DESCRIPTORS;
}

export function modelProviderLabel(type: string): string {
  return BY_TYPE.get(type)?.label ?? type;
}

/** The environment variable of a provider that always authenticates with an API key. */
export function modelProviderCredentialEnvironment(type: string): string | undefined {
  return BY_TYPE.get(type)?.credentialEnvironment;
}

/** Fails setup early instead of at the first request. */
export function requireSupportedSetupModel(type: string, model: string): void {
  const supported = BY_TYPE.get(type)?.supportedModels;
  if (!supported || supported.includes(model)) return;
  throw new Error(
    `Model "${model}" is not supported with the ${modelProviderLabel(type)} provider. Supported models: ${supported.join(", ")}.`,
  );
}
