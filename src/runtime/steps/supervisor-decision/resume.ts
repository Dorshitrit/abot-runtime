import { markInvocationContextMessage } from "../../../model-gateway/protocol/invocation-context.js";
import { projectRetiredWorkerPlanItems } from "../worker-plan/retired-work.js";
import type { ChatMessage } from "../../../model-gateway/types.js";
import { projectChildOwnExecutionClosing } from "../../context/child-own-execution-closing.js";
import type { RequestContextPinnedPart } from "../../context/request-context-contracts.js";
import { projectStoredCompletedRoleChild } from "../../orchestration/role-calls/child-return.js";
import type { RoleCallLedgerHead } from "../../orchestration/role-calls/index.js";
import {
  isSupervisorDelegateRoleId,
  SUPERVISOR_OBJECTIVE_MAX_LENGTH,
  type SupervisorResumeContext,
} from "./contracts.js";
import {
  isRoleCallResultText,
  normalizeRoleCallWorkingDirectory,
  isRoleCallReviewerVerdictReceiptBoundToChild,
  normalizeRoleCallWorkResultReceipt,
  type CompletedRoleChildResult,
} from "../../orchestration/role-calls/index.js";

type SupervisorContinuationParams = Readonly<{
  resume: SupervisorResumeContext;
  plannedChildren?: ReadonlySet<string>;
  currentCallId: string;
  currentInvocationAttempt: number;
}>;

/** Only the exact current child return can hand its steering decision to this caller. */
export function hasSupervisorWorkerSteeringHandoff(
  params: SupervisorContinuationParams,
): boolean {
  const child = validateSupervisorContinuation(params);
  validateCompletedChild(child, params.currentCallId);
  return child.roleId === "worker" && child.outcome === "yielded";
}

/** A later direct Worker may also yield. Never reuse a previous plan's remainder for it. */
export function projectSupervisorRetiredPlanMessages(
  head?: RoleCallLedgerHead,
  resume?: SupervisorResumeContext,
): readonly ChatMessage[] {
  if (!head || !resume || head.state.rootCallId !== resume.callerCallId) return [];
  const root = head.state.calls.find(call => call.callId === resume.callerCallId);
  if (!root || root.childCallIds.at(-1) !== resume.returnedChildCallId) return [];
  const returned = resume.completedChildren.find(child => child.childCallId === resume.returnedChildCallId);
  if (returned?.outcome !== "yielded") return [];
  const retired = projectRetiredWorkerPlanItems(head, root);
  if (!retired || retired.steeringVersion !== returned.steeringVersion) return [];
  return [markInvocationContextMessage({ role: "system", content: JSON.stringify(retired) })];
}

/** Rebuild root-owned source returns after reads or capability continuations. */
export function buildCompletedSupervisorChildContinuationParts(
  head?: RoleCallLedgerHead,
): readonly RequestContextPinnedPart[] {
  const history = projectCompletedSupervisorChildHistory(head);
  if (!history) return [];
  return buildSupervisorChildContinuationParts({
    currentCallId: history.callerCallId, currentInvocationAttempt: history.invocationAttempt,
    resume: history,
  });
}

/** Previous results survive a root tool call, without a new child steering handoff. */
export function projectCompletedSupervisorChildHistory(
  head?: RoleCallLedgerHead,
): SupervisorResumeContext | undefined {
  const root = head?.state.calls.find(({ callId }) => callId === head.state.rootCallId);
  if (!head || !root) return undefined;
  const completedChildren = root.childCallIds.flatMap((childCallId) => {
    if (head.state.calls.find(({ callId }) => callId === childCallId)?.status !== "completed") return [];
    return [projectStoredCompletedRoleChild(head.state, { callerCallId: root.callId, childCallId }, head.policy)];
  });
  const returned = completedChildren.at(-1);
  if (!returned) return undefined;
  return {
    callerCallId: root.callId, invocationAttempt: root.activationCount,
    returnedChildCallId: returned.childCallId, returnedResultRef: returned.resultRef, completedChildren,
  };
}

export function buildSupervisorContinuationPart(
  params: SupervisorContinuationParams,
): RequestContextPinnedPart {
  validateSupervisorContinuation(params);
  return Object.freeze({
    sourceRef: [
      "supervisor-children",
      params.currentCallId,
      String(params.currentInvocationAttempt),
      params.resume.returnedResultRef,
    ].join(":"),
    category: "role_continuation",
    retention: "compactable",
    messages: Object.freeze(
      params.resume.completedChildren.flatMap((child) =>
        buildCompletedChildMessages(child, params.currentCallId, params.plannedChildren),
      ),
    ),
    compactMessages: Object.freeze(
      params.resume.completedChildren.map((child) =>
        buildCompactCompletedChildMessage(child, params.currentCallId),
      ),
    ),
  });
}

/** Keep each child's full and compact views at the same continuation position. */
export function buildSupervisorChildContinuationParts(
  params: SupervisorContinuationParams,
): readonly RequestContextPinnedPart[] {
  validateSupervisorContinuation(params);
  return Object.freeze(
    params.resume.completedChildren.map((child) =>
      Object.freeze({
        sourceRef: `supervisor-child:${params.currentCallId}:${child.resultRef}`,
        category: "role_continuation" as const,
        retention: "compactable" as const,
        messages: buildCompletedChildMessages(child, params.currentCallId, params.plannedChildren),
        compactMessages: Object.freeze([
          buildCompactCompletedChildMessage(child, params.currentCallId),
        ]),
      }),
    ),
  );
}

function validateSupervisorContinuation(
  params: SupervisorContinuationParams,
): CompletedRoleChildResult {
  if (
    params.resume.callerCallId !== params.currentCallId ||
    params.resume.invocationAttempt !== params.currentInvocationAttempt ||
    params.resume.completedChildren.length === 0
  ) {
    throw new Error("supervisor_resume_caller_mismatch");
  }
  const returnedChild = params.resume.completedChildren.find(
    (child) =>
      child.childCallId === params.resume.returnedChildCallId &&
      child.resultRef === params.resume.returnedResultRef,
  );
  if (
    returnedChild?.childCallId !== params.resume.returnedChildCallId ||
    returnedChild.resultRef !== params.resume.returnedResultRef
  ) {
    throw new Error("supervisor_resume_result_mismatch");
  }
  return returnedChild;
}

function buildCompletedChildMessages(
  child: CompletedRoleChildResult,
  currentCallId: string,
  plannedChildren?: ReadonlySet<string>,
): readonly ChatMessage[] {
  // Runtime dispatched these items. Preserve the objective with its receipt
  // instead of inventing an assistant delegation for each Worker.
  if (child.roleId === "worker" && plannedChildren?.has(child.childCallId)) {
    return Object.freeze([buildCompactCompletedChildMessage(child, currentCallId)]);
  }
  validateCompletedChild(child, currentCallId);
  return Object.freeze([
    Object.freeze({
      role: "assistant" as const,
      content: JSON.stringify({
        action: "invoke_role",
        roleId: child.roleId,
        objective: child.objective,
        ...(child.workingDirectory !== undefined
          ? { workingDirectory: child.workingDirectory }
          : {}),
        ...(child.workerCapabilityScope
          ? { workerCapabilityScope: child.workerCapabilityScope }
          : {}),
      }),
    }),
    Object.freeze({
      role: "user" as const,
      content: JSON.stringify({
        kind: "runtime_child_result",
        callerCallId: child.callerCallId,
        childCallId: child.childCallId,
        resultRef: child.resultRef,
        roleId: child.roleId,
        outcome: child.outcome,
      ...(child.steeringVersion !== undefined ? { steeringVersion: child.steeringVersion } : {}),
        summary: child.summary,
        ...(child.workLineage
          ? { dependencyResultRefs: child.dependencyResultRefs }
          : {}),
        ...projectCompletedChildReceipt(child),
        ...projectChildOwnExecutionClosing(child),
      }),
    }),
  ]);
}

function buildCompactCompletedChildMessage(
  child: CompletedRoleChildResult,
  currentCallId: string,
): ChatMessage {
  validateCompletedChild(child, currentCallId);
  return Object.freeze({
    role: "user" as const,
    content: JSON.stringify({
      kind: "runtime_child_result",
      callerCallId: child.callerCallId,
      childCallId: child.childCallId,
      resultRef: child.resultRef,
      roleId: child.roleId,
      delegatedObjective: child.objective,
      ...(child.workingDirectory !== undefined
        ? { workingDirectory: child.workingDirectory }
        : {}),
      ...(child.workerCapabilityScope
        ? { workerCapabilityScope: child.workerCapabilityScope }
        : {}),
      dependencyResultRefs: child.dependencyResultRefs,
      outcome: child.outcome,
      ...(child.steeringVersion !== undefined ? { steeringVersion: child.steeringVersion } : {}),
      summary: child.summary,
      ...projectCompletedChildReceipt(child),
      ...projectChildOwnExecutionClosing(child),
    }),
  });
}

function validateCompletedChild(
  child: CompletedRoleChildResult,
  currentCallId: string,
): void {
  if (child.callerCallId !== currentCallId) {
    throw new Error("supervisor_resume_caller_mismatch");
  }
  if (
    child.childCallId === child.callerCallId ||
    !child.childCallId ||
    !child.resultRef ||
    !isSupervisorDelegateRoleId(child.roleId) ||
    !boundedText(child.objective, SUPERVISOR_OBJECTIVE_MAX_LENGTH) ||
    !hasValidChildReturnOutcome(child) ||
    !isRoleCallResultText(child.summary)
  ) {
    throw new Error("supervisor_resume_child_invalid");
  }
  if (!hasValidCompletedChildReceiptProjection(child)) {
    throw new Error("supervisor_resume_child_invalid");
  }
  if (
    child.workingDirectory !== undefined &&
    ((child.roleId !== "planner" && child.roleId !== "worker") ||
      normalizeRoleCallWorkingDirectory(child.workingDirectory) !== child.workingDirectory)
  ) {
    throw new Error("supervisor_resume_child_invalid");
  }
}

function projectCompletedChildReceipt(
  child: CompletedRoleChildResult,
): Readonly<Record<string, unknown>> {
  if (!child.receipt) return Object.freeze({});
  if (child.receipt.kind === "work_result_v1") {
    return Object.freeze({
      workReceipt: child.receipt,
      workLineage: child.workLineage,
    });
  }
  return Object.freeze({ reviewerVerdict: child.receipt });
}

function hasValidCompletedChildReceiptProjection(
  child: CompletedRoleChildResult,
): boolean {
  if (!child.receipt) return child.workLineage === undefined;
  if (child.receipt.kind !== "work_result_v1") {
    if (child.workLineage !== undefined) return false;
    return isRoleCallReviewerVerdictReceiptBoundToChild({
      receipt: child.receipt,
      callerCallId: child.callerCallId,
      childCallId: child.childCallId,
      childRoleId: child.roleId,
      outcome: child.outcome,
      ...(child.steeringVersion !== undefined ? { steeringVersion: child.steeringVersion } : {}),
    });
  }
  const receipt = normalizeRoleCallWorkResultReceipt(child.receipt);
  if (!receipt) return false;
  if (child.roleId !== "planner" && child.roleId !== "worker") return false;
  if (receipt.producerCallId !== child.childCallId) return false;
  if (receipt.callerCallId !== child.callerCallId) return false;
  if (child.workLineage?.kind !== "work_result_lineage_v1") return false;
  return child.workLineage.lineageFingerprint === receipt.lineageFingerprint;
}

function boundedText(value: string, maximumLength: number): boolean {
  return value.trim().length > 0 && value.length <= maximumLength;
}

function hasValidChildReturnOutcome(child: CompletedRoleChildResult): boolean {
  if (child.outcome === "completed" || child.outcome === "failed") return true;
  if (child.outcome !== "yielded" || child.roleId !== "worker") return false;
  return Number.isSafeInteger(child.steeringVersion) && child.steeringVersion! > 0;
}
