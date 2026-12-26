import type { RoleCallFrame, RoleCallLedgerHead } from "./contracts.js";
import type { RoleOperationSupervisionEntry } from "./operation-supervision.js";
import type { ROLE_OPERATION_INTERVENTION_LIMIT } from "./supervision-thresholds.js";

export const ROLE_OPERATION_SUPERVISION_NOTICE_KIND =
  "runtime_operation_supervision_v1" as const;

export type RoleOperationSupervisionNotice = Readonly<{
  kind: typeof ROLE_OPERATION_SUPERVISION_NOTICE_KIND;
  authority: "runtime_state";
  presenceEffect: "passive_mechanical_intervention_not_user_intent";
  stage: "warning" | "intervention";
  actionFingerprint: string;
  priorOutcome: "succeeded" | "failed";
  outcomeFingerprint: string;
  originExecutionId: string;
  matchingOutcomeCount: number;
  interventionCount: 0 | typeof ROLE_OPERATION_INTERVENTION_LIMIT;
}>;

/** Projects only supervision evidence created for this exact activation. */
export function projectImmediateRoleOperationSupervisionNotices(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): readonly RoleOperationSupervisionNotice[] {
  if (!isCurrentActiveCall(head, call)) return Object.freeze([]);
  const { entries } = head.state.operationSupervision;
  const intervention = entries.find((entry) => entry.stage === "intervened");
  if (intervention) {
    const immediate =
      intervention.interventionCallId === call.callId &&
      intervention.interventionInvocationAttempt + 1 === call.activationCount;
    return Object.freeze(immediate ? [createNotice(intervention)] : []);
  }

  // The final decision in a cycle triggers the warning. The next repeated
  // decision may refer to a different, earlier receipt.
  const latest = head.state.capabilityExecutions.at(-1);
  if (
    latest?.status !== "settled" ||
    latest.callId !== call.callId ||
    latest.invocationAttempt + 1 !== call.activationCount
  )
    return Object.freeze([]);
  // A warning must not introduce another worker's evidence. Only an actual
  // repeat can trigger the existing cross-call intervention handoff.
  const anchor = entries[0];
  if (
    anchor?.stage !== "warning" ||
    !head.state.capabilityExecutions.some(
      (row) =>
        row.executionId === anchor.originExecutionId &&
        row.callId === call.callId,
    )
  )
    return Object.freeze([]);
  return Object.freeze(
    entries.flatMap((entry) =>
      entry.stage === "warning" ? [createNotice(entry)] : [],
    ),
  );
}

function createNotice(
  entry: Extract<
    RoleOperationSupervisionEntry,
    { stage: "warning" | "intervened" }
  >,
): RoleOperationSupervisionNotice {
  return Object.freeze({
    kind: ROLE_OPERATION_SUPERVISION_NOTICE_KIND,
    authority: "runtime_state" as const,
    presenceEffect: "passive_mechanical_intervention_not_user_intent" as const,
    stage: entry.stage === "intervened" ? "intervention" : "warning",
    actionFingerprint: entry.actionFingerprint,
    priorOutcome: entry.priorOutcome,
    outcomeFingerprint: entry.outcomeFingerprint,
    originExecutionId: entry.originExecutionId,
    matchingOutcomeCount: entry.matchingOutcomeCount,
    interventionCount:
      entry.stage === "intervened" ? entry.interventionCount : 0,
  });
}

function isCurrentActiveCall(
  head: RoleCallLedgerHead,
  call: RoleCallFrame,
): boolean {
  return (
    head.state.phase === "running" &&
    head.state.activeCallId === call.callId &&
    call.status === "active"
  );
}
