import type { ModelStep } from "../../shared/model-steps.js";
import type { ModelStepOutputDiagnostics } from "./model-step-port.js";

/** These consumers already respond to a cutoff by partitioning their sources. */
export function isCompactionStep(step: string | undefined): boolean {
  return step === "context.compact" || step?.startsWith("super.compact.") === true;
}

/** A provider returned only a prefix because its physical output capacity ended. */
export class ModelOutputIncompleteError extends Error {
  readonly code = "output_incomplete";
  readonly stage = "provider_completion";
  readonly modelStep: ModelStep | undefined;
  readonly steeringVersion: number | undefined;
  readonly providerCompletionReason: string | null;
  readonly providerInputTokens?: number;
  readonly providerOutputTokens?: number;
  readonly providerTotalTokens?: number;

  constructor(diagnostics: ModelStepOutputDiagnostics, modelStep?: ModelStep, readonly repairAttempts = 0) {
    super("output_incomplete");
    this.name = "ModelOutputIncompleteError";
    this.modelStep = modelStep;
    this.steeringVersion = diagnostics.steeringVersion;
    this.providerCompletionReason =
      diagnostics.providerCompletionReason ?? null;
    this.providerInputTokens = diagnostics.providerInputTokens;
    this.providerOutputTokens = diagnostics.providerOutputTokens;
    this.providerTotalTokens = diagnostics.providerTotalTokens;
  }
}

/** A single replacement across schema repairs and any owner-scoped evidence turns. */
export function createOutputRetryClaim(): () => boolean {
  let available = true;
  return () => {
    if (!available) return false;
    available = false;
    return true;
  };
}

/** Only known, terminal output limits authorize a replacement provider call. */
export function isExplicitOutputLimit(diagnostics: { providerCompletionReason?: unknown }): boolean {
  const reason = diagnostics.providerCompletionReason;
  return reason === "length" || reason === "max_tokens" || reason === "max_output_tokens" ||
    reason === "model_context_window_exceeded";
}

export function isOutputLimitCompletion(
  diagnostics: Pick<ModelStepOutputDiagnostics, "providerCompletionReason">,
): boolean {
  if (isExplicitOutputLimit(diagnostics)) return true;
  // Unknown limit-like reasons remain fail-closed and never authorize a retry or a partial answer.
  const reason = diagnostics.providerCompletionReason?.toLowerCase() ?? "";
  return (
    reason.includes("length") ||
    reason.includes("max_token") ||
    reason.includes("max_output")
  );
}

export function resolveOutputIncompleteError(
  diagnostics: ModelStepOutputDiagnostics,
  modelStep?: ModelStep,
  repairAttempts = 0,
): ModelOutputIncompleteError | undefined {
  return isOutputLimitCompletion(diagnostics)
    ? new ModelOutputIncompleteError(diagnostics, modelStep, repairAttempts)
    : undefined;
}

export function projectOutputDiagnostics(
  text: string,
  meta: Record<string, unknown>,
  steeringVersion: number,
): ModelStepOutputDiagnostics {
  const usage =
    meta.usage && typeof meta.usage === "object" && !Array.isArray(meta.usage)
      ? (meta.usage as Record<string, unknown>)
      : {};
  const transportOutputLength = readNonNegativeInteger(meta.outputLength);
  const terminalEventCount = readNonNegativeInteger(meta.terminalEventCount);
  const providerInputTokens = readNonNegativeInteger(usage.inputTokens);
  const providerOutputTokens = readNonNegativeInteger(usage.outputTokens);
  const providerTotalTokens = readNonNegativeInteger(usage.totalTokens);
  const hasCompletionReason = Object.prototype.hasOwnProperty.call(
    meta,
    "providerCompletionReason",
  );
  const completionReason = meta.providerCompletionReason;

  return Object.freeze({
    outputLength: text.length,
    steeringVersion,
    ...(transportOutputLength !== undefined ? { transportOutputLength } : {}),
    ...(terminalEventCount !== undefined ? { terminalEventCount } : {}),
    ...(hasCompletionReason &&
    (completionReason === null || typeof completionReason === "string")
      ? {
          providerCompletionReason:
            typeof completionReason === "string"
              ? completionReason.slice(0, 160)
              : null,
        }
      : {}),
    ...(providerInputTokens !== undefined ? { providerInputTokens } : {}),
    ...(providerOutputTokens !== undefined ? { providerOutputTokens } : {}),
    ...(providerTotalTokens !== undefined ? { providerTotalTokens } : {}),
  });
}

function readNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : undefined;
}
