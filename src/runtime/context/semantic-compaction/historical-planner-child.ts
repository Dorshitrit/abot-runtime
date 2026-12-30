import type { ChatMessage } from "../../../model-gateway/types.js";
import { projectChildOwnExecutionClosing } from "../child-own-execution-closing.js";
import {
  normalizeRoleCallWorkResultReceipt,
  type CompletedRoleChildResult,
} from "../../orchestration/role-calls/index.js";

/** Reconstruct the original bytes for validating child sources in saved Planner checkpoints. */
export function buildPlannerCompletedChildMessages(
  child: CompletedRoleChildResult,
  currentCallId: string,
  hasCanonicalPlanContext: boolean,
): readonly ChatMessage[] {
  if (child.callerCallId !== currentCallId) {
    throw new Error("planner_child_resume_caller_mismatch");
  }
  const workProjection = projectCompletedWorkerReceipt(child);
  const resultMessage = Object.freeze({
    role: "user" as const,
    content: JSON.stringify({
      kind: "runtime_child_result",
      callerCallId: child.callerCallId,
      childCallId: child.childCallId,
      resultRef: child.resultRef,
      roleId: child.roleId,
      ...(hasCanonicalPlanContext
        ? {
            delegatedObjective: child.objective,
            ...(child.roleId === "worker" && child.workingDirectory
              ? { workingDirectory: child.workingDirectory }
              : {}),
            ...(child.workerCapabilityScope
              ? { workerCapabilityScope: child.workerCapabilityScope }
              : {}),
          }
        : {}),
      ...(hasCanonicalPlanContext || workProjection
        ? { dependencyResultRefs: child.dependencyResultRefs }
        : {}),
      outcome: child.outcome,
      ...(child.steeringVersion !== undefined ? { steeringVersion: child.steeringVersion } : {}),
      summary: child.summary,
      ...(workProjection ?? {}),
      ...projectChildOwnExecutionClosing(child),
    }),
  });
  if (hasCanonicalPlanContext) {
    return Object.freeze([resultMessage]);
  }
  return Object.freeze([
    Object.freeze({
      role: "assistant" as const,
      content: JSON.stringify({
        action: "invoke_role",
        roleId: child.roleId,
        objective: child.objective,
        ...(child.roleId === "worker" && child.workingDirectory
          ? { workingDirectory: child.workingDirectory }
          : {}),
        ...(child.workerCapabilityScope
          ? { workerCapabilityScope: child.workerCapabilityScope }
          : {}),
      }),
    }),
    resultMessage,
  ]);
}

function projectCompletedWorkerReceipt(
  child: CompletedRoleChildResult,
): Readonly<{ workReceipt: unknown; workLineage: unknown }> | undefined {
  if (!child.receipt && !child.workLineage) return undefined;
  if (!child.receipt || !child.workLineage) {
    throw new Error("planner_child_resume_result_mismatch");
  }
  if (child.receipt.kind !== "work_result_v1") {
    throw new Error("planner_child_resume_result_mismatch");
  }
  const receipt = normalizeRoleCallWorkResultReceipt(child.receipt);
  if (!receipt) throw new Error("planner_child_resume_result_mismatch");
  if (child.roleId !== "worker") {
    throw new Error("planner_child_resume_result_mismatch");
  }
  if (receipt.producerCallId !== child.childCallId) {
    throw new Error("planner_child_resume_result_mismatch");
  }
  if (receipt.callerCallId !== child.callerCallId) {
    throw new Error("planner_child_resume_result_mismatch");
  }
  if (child.workLineage.kind !== "work_result_lineage_v1") {
    throw new Error("planner_child_resume_result_mismatch");
  }
  if (child.workLineage.lineageFingerprint !== receipt.lineageFingerprint) {
    throw new Error("planner_child_resume_result_mismatch");
  }
  return Object.freeze({
    workReceipt: receipt,
    workLineage: child.workLineage,
  });
}
