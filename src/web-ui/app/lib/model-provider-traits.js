/**
 * Browser-side facts about each model provider type. Forms read this table
 * instead of comparing provider names. A parity test keeps it equal to the
 * server's setup descriptors, which remain the authority.
 */
const TRAITS = new Map([
  ["ollama", { label: "Ollama", defaultAddress: "http://127.0.0.1:11434", discoversModels: true }],
  ["llamacpp", { label: "llama.cpp", defaultAddress: "http://127.0.0.1:8080" }],
  ["openai", {
    label: "OpenAI",
    credentialEnvironment: "OPENAI_API_KEY",
    contextWindowTokens: 256_000,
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
    promptCacheHelp: "Applies only to Execution Agent decisions. Requires GPT-5.6+ or compatible OpenAI API support for explicit cache boundaries. Unchecked keeps provider defaults.",
  }],
  ["openai-chatgpt", { label: "ChatGPT" }],
  ["anthropic", {
    label: "Anthropic",
    credentialEnvironment: "ANTHROPIC_API_KEY",
    discoversModels: true,
    contextWindowTokens: 200000,
    supportedModels: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"],
    promptCacheHelp: "Applies only to Execution Agent decisions. Repeated context is billed at the provider's cached rate. Unchecked sends every request uncached.",
  }],
]);

const NO_TRAITS = Object.freeze({});

export function modelProviderTraits(type) {
  return TRAITS.get(type) || NO_TRAITS;
}

export function modelProviderTypes() {
  return [...TRAITS.keys()];
}

export function isKnownModelProviderType(type) {
  return TRAITS.has(type);
}

export function modelProviderLabel(type) {
  return modelProviderTraits(type).label || type;
}

/** The provider authenticates with one API key the operator enters. */
export function usesProviderApiKey(type) {
  return typeof modelProviderTraits(type).credentialEnvironment === "string";
}

export function supportsProviderPromptCache(type) {
  return typeof modelProviderTraits(type).promptCacheHelp === "string";
}

/** The provider can list its models before a model ID is chosen. */
export function discoversProviderModels(type) {
  return modelProviderTraits(type).discoversModels === true;
}
