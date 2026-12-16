import type { CapabilityAdapterResult } from "../../orchestration/capability-adapters/index.js";
import type {
  WorkerCapabilityAdapterResult,
  WorkerCapabilityExecutionFreshness,
} from "../../orchestration/worker-capabilities/index.js";
import type { PayloadLifecycleEmitter } from "./payload-observability.js";
import { executionProtocolError } from "./errors.js";
import { requireCapabilityAdapterResult } from "./result-observer.js";
import { createRegisteredToolWorkerFailureOutcomeFingerprint } from "./failure-outcome-fingerprint.js";

import {
  STEERING_SUPERSEDED_BEFORE_EXTERNAL_EXECUTION,
  STEERING_SUPERSEDED_SUMMARY,
} from "../../orchestration/worker-capabilities/execution/execution-freshness.js";
export { STEERING_SUPERSEDED_BEFORE_EXTERNAL_EXECUTION };

export type PayloadLifecycleContext = Readonly<
  Omit<
    Parameters<PayloadLifecycleEmitter["emitPayloadLifecycle"]>[0],
    "phase" | "errorCode"
  >
>;

export function rejectPayloadLifecycle(params: {
  executor: PayloadLifecycleEmitter;
  lifecycle: PayloadLifecycleContext;
  code: string;
  message: string;
  fallback?: ReturnType<typeof payloadRejection>;
}): ReturnType<typeof payloadRejection> {
  const failed = params.executor.emitPayloadLifecycle({
    ...params.lifecycle,
    phase: "failed",
    errorCode: params.code,
  });
  return failed.status === "rejected"
    ? payloadRejection(failed.code, failed.message)
    : (params.fallback ?? payloadRejection(params.code, params.message));
}

export function payloadRejection(
  sourceIssueCode: string,
  message: string,
  evidenceSteeringVersion?: number,
): Readonly<{
  status: "rejected";
  result: WorkerCapabilityAdapterResult;
  sourceIssueCode: string;
  exactResult: CapabilityAdapterResult;
}> {
  const exactResult = requireCapabilityAdapterResult({
    kind: "runtime_capability_rejection_v1",
    authority: "runtime",
    status: "rejected",
    stage: "before_external_execution",
    code: sourceIssueCode,
    message,
    ...(evidenceSteeringVersion !== undefined ? { evidenceSteeringVersion } : {}),
  });
  return Object.freeze({
    status: "rejected" as const,
    result: Object.freeze({
      outcome: "failed" as const,
      observedEffect: "none" as const,
      failureOutcomeFingerprint:
        sourceIssueCode === STEERING_SUPERSEDED_BEFORE_EXTERNAL_EXECUTION
          ? null
          : createRegisteredToolWorkerFailureOutcomeFingerprint(exactResult),
    }),
    sourceIssueCode,
    exactResult,
  });
}

export function executionFreshnessRejection(
  freshness: WorkerCapabilityExecutionFreshness | undefined,
) {
  if (!freshness) return undefined;
  let current = false;
  try {
    current = freshness.isCurrent();
  } catch {
    current = false;
  }
  if (current) return undefined;
  const rejection = payloadRejection(
    STEERING_SUPERSEDED_BEFORE_EXTERNAL_EXECUTION,
    STEERING_SUPERSEDED_SUMMARY,
  );
  const { exactResult } = rejection;
  if (exactResult.kind !== "runtime_capability_rejection_v1")
    throw executionProtocolError("canonical_result_invalid");
  return Object.freeze({ ...rejection, exactResult });
}
