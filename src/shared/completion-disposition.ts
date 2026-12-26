import type { SessionReference } from "./session-references.js";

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

export type CompletedOutputSink = (
  output: string,
  disposition?: CompletionDisplayDisposition,
  outputStopReason?: OutputStopReason,
  sessionReferences?: readonly SessionReference[],
) => void | Promise<void>;

/** Keep legacy sinks' ordinary one-argument invocation unchanged. */
export function publishCompletedOutput(
  events: { completed: CompletedOutputSink },
  output: string,
  disposition: unknown,
  outputStopReason?: OutputStopReason,
  sessionReferences?: readonly SessionReference[],
): void | Promise<void> {
  if (disposition === "blocked") return events.completed(output, "blocked");
  if (sessionReferences?.length)
    return events.completed(output, undefined, outputStopReason, sessionReferences);
  if (outputStopReason === "max_output_tokens")
    return events.completed(output, undefined, outputStopReason);
  return events.completed(output);
}
