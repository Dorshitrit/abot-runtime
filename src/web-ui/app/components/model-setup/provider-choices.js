/** The new connections the model wizard offers, in display order. */
export const NEW_MODEL_PROVIDER_CHOICES = Object.freeze([
  { id: "new:openai-chatgpt", label: "ChatGPT", description: "Continue with ChatGPT · use your ChatGPT plan" },
  { id: "new:llamacpp", label: "New llama.cpp connection", description: "A separately running server with token reasoning controls" },
  { id: "new:openai", label: "New OpenAI connection", description: "A separate connection using your API key" },
  { id: "new:anthropic", label: "New Anthropic connection", description: "A separate connection using your API key" },
  { id: "new:ollama", label: "New Ollama connection", description: "A model on your computer or server" },
]);

export function isNewModelProviderChoice(choice) {
  return NEW_MODEL_PROVIDER_CHOICES.some((entry) => entry.id === choice);
}
