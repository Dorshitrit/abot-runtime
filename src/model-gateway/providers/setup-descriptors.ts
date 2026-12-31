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
  /** Published limits below the setup suggestion, not a list of supported model IDs. */
  contextWindowLimits?: Readonly<Record<string, number>>;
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
  { type: "openai", label: "OpenAI", credentialEnvironment: "OPENAI_API_KEY",
    profileDefaults: { ...HOSTED_EXECUTION_AGENT_DEFAULTS, contextWindowTokens: 256_000 },
    // https://developers.openai.com/api/docs/models/ — context, not maximum output.
    contextWindowLimits: Object.freeze({
      "chatgpt-4o-latest": 128_000,
      "gpt-3.5-turbo": 16_385,
      "gpt-4": 8_192,
      "gpt-4-turbo": 128_000,
      "gpt-4-turbo-preview": 128_000,
      "gpt-4o": 128_000,
      "gpt-4o-audio-preview": 128_000,
      "gpt-4o-mini": 128_000,
      "gpt-4o-mini-audio-preview": 128_000,
      "gpt-4o-mini-search-preview": 128_000,
      "gpt-4o-search-preview": 128_000,
      "gpt-5-chat-latest": 128_000,
      "gpt-5.1-chat-latest": 128_000,
      "gpt-5.2-chat-latest": 128_000,
      "gpt-5.3-chat-latest": 128_000,
      "gpt-audio": 128_000,
      "gpt-audio-mini": 128_000,
      "o1": 200_000,
      "o1-mini": 128_000,
      "o1-preview": 128_000,
      "o1-pro": 200_000,
      "o3": 200_000,
      "o3-deep-research": 200_000,
      "o3-mini": 200_000,
      "o3-pro": 200_000,
      "o4-mini": 200_000,
      "o4-mini-deep-research": 200_000,
    }),
  },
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

export function setupContextWindowTokens(type: string, model: string): number | undefined {
  const descriptor = BY_TYPE.get(type);
  const suggested = descriptor?.profileDefaults.contextWindowTokens;
  const limits = descriptor?.contextWindowLimits;
  if (!limits || suggested === undefined) return suggested;
  const id = model.replace(/-\d{4}-\d{2}-\d{2}$/u, "");
  return Object.hasOwn(limits, id) ? Math.min(suggested, limits[id]!) : suggested;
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
