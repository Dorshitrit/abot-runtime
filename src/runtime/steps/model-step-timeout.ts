import type { ModelStep } from "../../shared/model-steps.js";
import { randomUUID } from "node:crypto";
import { attachSourceIssueId } from "../../shared/source-issue.js";

/** Identifies a deadline owned by one model step, never the request budget. */
export class ModelStepTimeoutError extends Error {
  readonly stage = "model_step_timeout";
  readonly issueId = randomUUID();
  readonly occurredAt = Date.now();

  constructor(
    readonly code: string,
    readonly modelStep: ModelStep,
    readonly timeoutMs?: number,
  ) {
    super(code);
    this.name = "ModelStepTimeoutError";
    attachSourceIssueId(this, this.issueId);
  }
}

export function createModelStepAbort(params: {
  parentSignal: AbortSignal;
  modelStep: ModelStep;
  timeoutMs: number;
  timeoutReason: string;
  reasoningLimitMs?: number;
  onExtend?: (deadlineMs: number) => void;
}): {
  signal: AbortSignal;
  recordReasoningProgress: () => void;
  dispose: () => void;
} {
  const controller = new AbortController();
  const abortFromParent = () => {
    controller.abort(params.parentSignal.reason);
  };

  if (params.parentSignal.aborted) {
    abortFromParent();
  } else {
    params.parentSignal.addEventListener("abort", abortFromParent, {
      once: true,
    });
  }

  // All provider attempts use the same monotonic clock. A retry alone earns no time.
  const startedAt = performance.now();
  let deadlineMs = params.timeoutMs;
  const elapsedMs = () => Math.floor(performance.now() - startedAt);
  function recordReasoningProgress(): void {
    if (!params.reasoningLimitMs || controller.signal.aborted) return;
    const elapsed = elapsedMs();
    if (elapsed >= deadlineMs) return;
    deadlineMs = Math.min(params.reasoningLimitMs, elapsed + params.timeoutMs);
  }

  // Only reschedule at the previous deadline, never for each incoming token.
  function checkDeadline(): void {
    if (controller.signal.aborted) return;
    const remainingMs = deadlineMs - elapsedMs();
    if (deadlineMs > params.timeoutMs && remainingMs > 0) {
      params.onExtend?.(deadlineMs);
      timeout = setTimeout(checkDeadline, remainingMs);
      return;
    }
    controller.abort(
      new ModelStepTimeoutError(params.timeoutReason, params.modelStep, deadlineMs),
    );
  }
  let timeout = setTimeout(checkDeadline, params.timeoutMs);

  return {
    signal: controller.signal,
    recordReasoningProgress,
    dispose: () => {
      clearTimeout(timeout);
      params.parentSignal.removeEventListener("abort", abortFromParent);
    },
  };
}
