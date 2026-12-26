import { exactKeys, isRecord } from "../validation/strict-record.js";

export const CONTROLS_OUTPUT_LIMIT_EXPLANATION =
  "The model ran out of output tokens while writing the tool arguments. This selection did not run.";

const FAILURE_FIELDS = [
  "kind", "authority", "presenceEffect", "callId", "parentCallId",
  "roleId", "reason", "modelStep", "validationStage",
];

/** Explain a reported cutoff only in the model view. Never use a summary to authorize a retry. */
export function roleOutputLimitExplanation(
  result: Readonly<{ producerCallId: string; roleId: string; outcome: string; summary: string }>,
  callerCallId: string | null | undefined,
): string | undefined {
  if (result.outcome !== "failed" || !callerCallId) return;
  let failure: unknown;
  try {
    failure = JSON.parse(result.summary);
  } catch {
    return;
  }
  if (!isRecord(failure) || !exactKeys(failure, FAILURE_FIELDS)) return;
  if (failure.kind !== "runtime_role_model_output_failure_v1" ||
      failure.authority !== "runtime_validation" ||
      failure.presenceEffect !== "passive_failure_not_work_or_review_evidence" ||
      failure.callId !== result.producerCallId || failure.parentCallId !== callerCallId ||
      failure.roleId !== result.roleId || failure.reason !== "output_incomplete" ||
      failure.validationStage !== "provider_completion" ||
      typeof failure.modelStep !== "string" || !failure.modelStep.trim()) return;
  if (failure.modelStep === "capability.controls" && result.roleId === "worker")
    return CONTROLS_OUTPUT_LIMIT_EXPLANATION;
  return "The model ran out of output tokens before it could finish this response. Earlier actions may still have succeeded.";
}
