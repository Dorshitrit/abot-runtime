import { resetConnectionRoute } from "./connection-state.js";
import { defaultSetupProviderAddress } from "./validation.js";

const MANAGED = "managed:llamacpp";
const direct = {
  ollama: ["Use Ollama directly", "Connect to a running Ollama server. Ollama runs the model."],
  llamacpp: ["Connect to a llama.cpp server", "Use a llama-server you already started and manage."],
};

export function providerOptions(state) {
  const options = [];
  for (const provider of state.providers) {
    const type = provider.id.replace(/^new:/, "");
    if (!Object.hasOwn(direct, type)) {
      options.push(provider);
      continue;
    }
    if (type === "llamacpp" && state.canManageLlama) {
      options.push({ id: MANAGED, type, label: "Let ABot run a local model",
        description: "ABot starts llama.cpp for you. Use a compatible model from Ollama or a GGUF file." });
    }
    const [label, description] = direct[type];
    options.push({ ...provider, type, label, description });
  }
  return options;
}

export function selectedOption(state) {
  const provider = state.choice ?? state.provider;
  if (state.llamaMode !== "managed") return provider;
  return ["new:llamacpp", "llamacpp"].includes(provider) ? MANAGED : provider;
}

/** Only the wizard knows about the two routes. The provider ID stays canonical. */
export function chooseProviderOption(state, option, resetManaged) {
  const adding = state.choice !== undefined;
  const previous = state.choice ?? state.provider;
  const managed = option === MANAGED;
  const localId = adding ? "new:llamacpp" : "llamacpp";
  const value = managed ? localId : option;
  const changed = option !== selectedOption(state);
  if (!changed) return { value, changed };
  resetManaged();
  state.llamaMode = managed ? "managed" : "manual";
  if (previous === value) {
    resetConnectionRoute(state);
    state[adding ? "model" : "modelId"] = "";
    state.baseUrl = defaultSetupProviderAddress("llamacpp");
  }
  return { value, changed };
}

export function changesServerSelection(field) {
  return ["model-id", "context-window", "llamacpp-base-url", "api-key"].includes(field);
}
