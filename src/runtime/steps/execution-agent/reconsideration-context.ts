import { hasSettledMemoryRecallActivationRange } from "../../orchestration/role-calls/memory-recall-state-validation.js";
import { CONTROLS_OUTPUT_LIMIT_EXPLANATION } from "../../context/output-limit-explanation.js";
import type {
  RoleCallFrame,
  RoleCallLedgerHead,
  RoleCapabilitySelectionReconsideration,
} from "../../orchestration/role-calls/index.js";
import { isRoleCapabilityReconsiderationBoundToScope } from "../../orchestration/role-calls/index.js";
import { SUPERVISION_LIMITS } from "../../orchestration/role-calls/supervision-thresholds.js";

export const EXECUTION_CAPABILITY_RECONSIDERATION_MESSAGE_KIND =
  "runtime_execution_capability_reconsideration_v1" as const;

export function projectImmediateCapabilityReconsideration(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  currentSteeringVersion?: number,
): Record<string, unknown> | undefined {
  const reconsideration = call.lastCapabilitySelectionReconsideration;
  if (!reconsideration) return undefined;
  if (
    currentSteeringVersion !== undefined &&
    !isRoleCapabilityReconsiderationBoundToScope({
      call,
      steeringVersion: currentSteeringVersion,
    })
  ) {
    return undefined;
  }
  if (
    !hasSettledMemoryRecallActivationRange(
      head.state,
      call.callId,
      reconsideration.invocationAttempt + 1,
      call.activationCount,
    )
  ) {
    return undefined;
  }
  return projectCapabilityReconsideration(
    reconsideration,
    projectImmediateCapabilitySelectionSupervision(head, call, reconsideration),
  );
}

function projectCapabilityReconsideration(
  reconsideration: RoleCapabilitySelectionReconsideration,
  supervision: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const { cause } = reconsideration;
  const outputLimited = cause.kind === "refinement_invalid_output" &&
    cause.validationStage === "provider_completion" && cause.issues.some(issue => issue.code === "output_incomplete");
  return {
    kind: EXECUTION_CAPABILITY_RECONSIDERATION_MESSAGE_KIND,
    authority: "canonical_role_call_ledger",
    presenceEffect: "passive_continuity_not_next_action",
    outcome: "reconsidered_before_execution",
    executionOccurred: false,
    invocationAttempt: reconsideration.invocationAttempt,
    steeringVersion: reconsideration.steeringVersion,
    fingerprint: reconsideration.fingerprint,
    cause,
    ...(outputLimited ? { outputLimitExplanation: CONTROLS_OUTPUT_LIMIT_EXPLANATION } : {}),
    selection: {
      action: reconsideration.selection.action,
      workingDirectory: reconsideration.selection.workingDirectory,
      invocations: reconsideration.selection.invocations.map((invocation) => ({
        capabilityId: invocation.capabilityId,
        selectionControls: JSON.parse(
          invocation.selectionControlsJson,
        ) as unknown,
      })),
    },
    ...(supervision ? { supervision } : {}),
  };
}

function projectImmediateCapabilitySelectionSupervision(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
  reconsideration: RoleCapabilitySelectionReconsideration,
): Record<string, unknown> | undefined {
  const supervision = head.state.capabilitySelectionSupervision;
  const record = supervision.records.at(-1);
  if (
    !record ||
    record.stage === "tracking" ||
    supervision.epoch?.callId !== call.callId ||
    supervision.epoch.steeringVersion !== reconsideration.steeringVersion ||
    record.invocationAttempt !== reconsideration.invocationAttempt ||
    record.receiptFingerprint !== reconsideration.fingerprint
  ) {
    return undefined;
  }
  return Object.freeze({
    authority: "canonical_role_call_ledger",
    presenceEffect: "passive_mechanical_supervision_not_next_action",
    callId: call.callId,
    invocationAttempt: record.invocationAttempt,
    steeringVersion: supervision.epoch.steeringVersion,
    executionOccurred: false,
    stage: record.stage,
    trigger: record.trigger,
    selectionFingerprint: record.supervisionFingerprint,
    matchingSelectionCount: record.identityCount,
    totalReconsiderationCount: record.totalCount,
    limits: SUPERVISION_LIMITS,
  });
}
