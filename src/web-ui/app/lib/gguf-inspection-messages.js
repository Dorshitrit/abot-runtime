// Only these fixed explanations may cross the manual GGUF inspection boundary.
export const ggufMessages = Object.freeze({
  unknown: "Could not check the GGUF. Verify the files and try again.",
  unsupported: "Unsupported model metadata or template.",
  context: "Missing or unsupported context length.",
  split: "Split files are not supported. Choose a single GGUF file.",
  pooling: "Unsupported pooling metadata.",
  template: "No usable built-in chat template. Add a GGUF with a custom template or connect to Ollama directly.",
  embeddingFiles: "Embedding models cannot use a chat template or vision projector. Clear both fields under Advanced model files and try again.",
  missing: "A local file is missing. Check the paths on the computer running ABot.",
  permission: "ABot cannot read this model. Check file permissions.",
  metadata: "Unreadable or unsupported GGUF metadata.",
  settings: "Check the model name and use absolute paths for all files.",
});

export function safeGgufMessage(value) {
  if (Object.values(ggufMessages).includes(value)) return value;
  return ggufMessages.unknown;
}
