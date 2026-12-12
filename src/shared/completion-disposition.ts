/** Optional display metadata; absence retains ordinary completion semantics. */
export type CompletionDisplayDisposition = "blocked";
export type OutputStopReason = "max_output_tokens";

export function outputStopReasonFields(value: unknown): { outputStopReason?: OutputStopReason } {
  return value === "max_output_tokens" ? { outputStopReason: value } : {};
}

export function completionDisplayFields(
  disposition: unknown,
  outputStopReason?: unknown,
): { disposition?: CompletionDisplayDisposition; outputStopReason?: OutputStopReason } {
  return disposition === "blocked" ? { disposition } : outputStopReasonFields(outputStopReason);
}

/** Keep legacy sinks' ordinary one-argument invocation unchanged. */
export function publishCompletedOutput(
  events: {
    completed(
      output: string,
      disposition?: CompletionDisplayDisposition,
      outputStopReason?: OutputStopReason,
    ): void | Promise<void>;
  },
  output: string,
  disposition: unknown,
  outputStopReason?: OutputStopReason,
): void | Promise<void> {
  if (disposition === "blocked") return events.completed(output, "blocked");
  if (outputStopReason === "max_output_tokens")
    return events.completed(output, undefined, outputStopReason);
  return events.completed(output);
}
