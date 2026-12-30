import { isIssuedWorkerReportBinding } from "../../role-calls/worker-report-binding.js";
import {
  isRoleCallWorkingDirectoryRoleId,
  isRoleCallResultText,
  normalizeRoleCallWorkingDirectory,
  normalizeRoleCallResultReceipt,
  parseRoleCallPlanBinding,
  parseRoleCallWorkerCapabilityScope,
} from "../../role-calls/index.js";
import { isRuntimeDelegateRoleId } from "../../roles.js";
import { isRoleApprovalWait } from "../approval-continuation.js";
import { isRuntimeRoleSteeringYield } from "./steering-yield.js";
import type {
  RoleExecutionResult,
  RoleExecutorActivationResult,
  RoleOperationSupervisionInterventionContinuation,
} from "../contracts.js";

export function normalizeRoleExecutorActivationResult<TValue>(
  input: RoleExecutorActivationResult<TValue>,
  maxObjectiveLength: number,
):
  | Readonly<{
      ok: true;
      value: RoleExecutorActivationResult<TValue>;
    }>
  | Readonly<{ ok: false; issueCode: string }> {
  if (!isPlainRecord(input)) {
    return { ok: false, issueCode: "result_not_object" };
  }
  if (isRoleApprovalWait(input)) return { ok: true, value: input };
  if (isRuntimeRoleSteeringYield(input)) return { ok: true, value: input };
  if (input.kind === "terminal") {
    const receipt = normalizeRoleCallResultReceipt(input.receipt);
    if (
      !hasExactKeys(
        input,
        ["kind", "outcome", "summary"],
        ["receipt", "value", "workerReportBinding", "toolChangeRequested"],
      ) ||
      (input.outcome !== "completed" && input.outcome !== "failed") ||
      (input.toolChangeRequested !== undefined &&
        (input.toolChangeRequested !== true || input.outcome !== "failed")) ||
      (input.workerReportBinding !== undefined && !isIssuedWorkerReportBinding(input.workerReportBinding)) ||
      receipt === null
    ) {
      return { ok: false, issueCode: "terminal_shape_invalid" };
    }
    if (!isRoleCallResultText(input.summary)) {
      return { ok: false, issueCode: "summary_invalid" };
    }
    return {
      ok: true,
      value: Object.freeze({
        kind: "terminal",
        outcome: input.outcome,
        summary: input.summary.trim(),
        ...(receipt ? { receipt } : {}),
        ...(input.workerReportBinding ? { workerReportBinding: input.workerReportBinding } : {}),
        ...(input.toolChangeRequested ? { toolChangeRequested: true } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
      }) as RoleExecutionResult<TValue>,
    };
  }
  if (input.kind === "invoke_role") {
    const plannerPlan =
      input.plannerPlan === undefined
        ? undefined
        : parseRoleCallPlanBinding(input.plannerPlan);
    const workerCapabilityScope =
      input.workerCapabilityScope === undefined
        ? undefined
        : parseRoleCallWorkerCapabilityScope(input.workerCapabilityScope);
    const workingDirectory = normalizeRoleCallWorkingDirectory(
      input.workingDirectory,
    );
    if (
      !hasExactKeys(
        input,
        ["kind", "roleId", "objective"],
        ["plannerPlan", "workerCapabilityScope", "workingDirectory", "workerSteeringVersion"],
      ) ||
      !isRuntimeDelegateRoleId(input.roleId) ||
      typeof input.objective !== "string" ||
      input.objective.trim().length === 0 ||
      input.objective.length > maxObjectiveLength ||
      (input.plannerPlan !== undefined && !plannerPlan) ||
      (input.workerCapabilityScope !== undefined && !workerCapabilityScope) ||
      (workerCapabilityScope !== undefined && input.roleId !== "worker") ||
      !isWorkerDelegationSteeringValid(input.roleId, input.workerSteeringVersion) ||
      (input.workingDirectory !== undefined && !workingDirectory) ||
      (workingDirectory !== undefined &&
        !isRoleCallWorkingDirectoryRoleId(input.roleId))
    ) {
      return { ok: false, issueCode: "child_invocation_shape_invalid" };
    }
    return {
      ok: true,
      value: Object.freeze({
        kind: "invoke_role",
        roleId: input.roleId,
        objective: input.objective.trim(),
        ...(input.workerSteeringVersion !== undefined
          ? { workerSteeringVersion: input.workerSteeringVersion }
          : {}),
        ...(workerCapabilityScope ? { workerCapabilityScope } : {}),
        ...(workingDirectory !== undefined ? { workingDirectory } : {}),
        ...(plannerPlan ? { plannerPlan } : {}),
      }),
    };
  }
  if (
    input.kind !== "continue" ||
    !hasExactKeys(input, ["kind", "continuation"]) ||
    !isPlainRecord(input.continuation)
  ) {
    return { ok: false, issueCode: "continuation_shape_invalid" };
  }
  if (
    hasExactKeys(input.continuation, ["kind", "commit"]) &&
    input.continuation.kind === "operation_supervision_intervention" &&
    isPlainRecord(input.continuation.commit)
  ) {
    return {
      ok: true,
      value: Object.freeze({
        kind: "continue",
        continuation: Object.freeze({
          kind: "operation_supervision_intervention",
          commit: input.continuation.commit,
        }) as RoleOperationSupervisionInterventionContinuation,
      }),
    };
  }
  if (
    hasExactKeys(input.continuation, ["kind", "executionId"]) &&
    input.continuation.kind === "capability_execution" &&
    isCapabilityExecutionId(input.continuation.executionId)
  ) {
    return {
      ok: true,
      value: Object.freeze({
        kind: "continue",
        continuation: Object.freeze({
          kind: "capability_execution",
          executionId: input.continuation.executionId,
        }),
      }),
    };
  }
  if (
    hasExactKeys(input.continuation, ["kind", "executionIds"]) &&
    input.continuation.kind === "capability_batch_execution" &&
    Array.isArray(input.continuation.executionIds) &&
    input.continuation.executionIds.length >= 2 &&
    input.continuation.executionIds.every(isCapabilityExecutionId) &&
    new Set(input.continuation.executionIds).size ===
      input.continuation.executionIds.length
  ) {
    return {
      ok: true,
      value: Object.freeze({
        kind: "continue",
        continuation: Object.freeze({
          kind: "capability_batch_execution",
          executionIds: Object.freeze([...input.continuation.executionIds]),
        }),
      }),
    };
  }
  return { ok: false, issueCode: "continuation_shape_invalid" };
}

function isWorkerDelegationSteeringValid(roleId: string, version: number | undefined): boolean {
  if (version === undefined) return true;
  if (roleId !== "worker") return false;
  if (!Number.isSafeInteger(version)) return false;
  return version >= 0;
}

function hasExactKeys(
  input: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(input);
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key)) &&
    keys.length >= required.length &&
    keys.length <= required.length + optional.length
  );
}

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(input);
  return prototype === Object.prototype || prototype === null;
}

function isCapabilityExecutionId(input: unknown): input is string {
  return (
    typeof input === "string" &&
    input.length <= 128 &&
    /^capability-execution-[1-9][0-9]*$/u.test(input)
  );
}
