/** The new connections the model wizard offers, in display order. */
export const NEW_MODEL_PROVIDER_CHOICES = Object.freeze([
  { id: "new:openai-chatgpt", label: "ChatGPT", description: "Sign in with your ChatGPT account" },
  { id: "new:llamacpp", label: "llama.cpp", description: "Connect to a llama.cpp server" },
  { id: "new:openai", label: "OpenAI", description: "Use your OpenAI API key" },
  { id: "new:anthropic", label: "Anthropic", description: "Use your Anthropic API key" },
  { id: "new:ollama", label: "Ollama", description: "Connect to Ollama on your computer or server" },
]);

export function isNewModelProviderChoice(choice) {
  return NEW_MODEL_PROVIDER_CHOICES.some((entry) => entry.id === choice);
}
