/**
 * Request rules differ per model (thinking, sampling, forced tool choice,
 * mid-conversation system messages). Only models this adapter was verified
 * against are accepted; any other id fails before a request is sent.
 */
export const SUPPORTED_ANTHROPIC_MODELS: readonly string[] = Object.freeze([
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "claude-fable-5-2",
]);
