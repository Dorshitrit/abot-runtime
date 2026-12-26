import {
  matchesOperationDecision,
  replayOperationDecisions,
} from "./operation-cycles.js";
import type {
  RoleCallCommitEffect,
  RoleCallLedgerCommitResult,
  RoleCallLedgerHead,
  RoleCapabilityExecution,
} from "./contracts.js";
import {
  isRecordedOperationWarningCount,
  ROLE_OPERATION_INTERVENTION_LIMIT,
  SUPERVISION_LIMITS,
} from "./supervision-thresholds.js";

export const ROLE_OPERATION_FINGERPRINT_PATTERN = /^sha256:[a-f0-9]{64}$/;
export const ROLE_OPERATION_FAILURE_FINGERPRINT_PATTERN =
  /^sha256:[a-f0-9]{64}$/;

export type RoleOperationFingerprint = string;
export type RoleOperationOutcome = "succeeded" | "failed";
export type RoleOperationOutcomeFingerprint = string;

export type RoleOperationIdentity = Readonly<{
  capabilityId: string;
  actionFingerprint: RoleOperationFingerprint;
}>;

type RoleOperationSupervisionEntryBase = RoleOperationIdentity &
  Readonly<{
    priorOutcome: RoleOperationOutcome;
    outcomeFingerprint: RoleOperationOutcomeFingerprint;
    originExecutionId: string;
  }>;

export type RoleOperationSupervisionInterventionRecord =
  RoleOperationSupervisionEntryBase &
    Readonly<{
      matchingOutcomeCount: number;
      interventionCount: typeof ROLE_OPERATION_INTERVENTION_LIMIT;
      interventionCallId: string;
      interventionInvocationAttempt: number;
    }>;

export type RoleOperationSupervisionEntry =
  | (RoleOperationSupervisionEntryBase &
      Readonly<{
        stage: "tracking";
        matchingOutcomeCount: number;
      }>)
  | (RoleOperationSupervisionEntryBase &
      Readonly<{
        stage: "warning";
        matchingOutcomeCount: number;
      }>)
  | (RoleOperationSupervisionInterventionRecord &
      Readonly<{
        stage: "intervened";
      }>);

export type RoleOperationSupervisionState = Readonly<{
  entries: readonly RoleOperationSupervisionEntry[];
  interventions: readonly RoleOperationSupervisionInterventionRecord[];
}>;

export type RoleOperationSupervisionAttemptDecision =
  | Readonly<{ disposition: "execute" }>
  | Readonly<{
      disposition: "intervene";
      state: RoleOperationSupervisionState;
      entry: Extract<RoleOperationSupervisionEntry, { stage: "intervened" }>;
    }>
  | Readonly<{
      disposition: "reject";
      issueCode: "operation_supervision_limit_exceeded";
    }>;

export type RoleOperationSupervisionSettlement = Readonly<{
  callId: string;
  invocationAttempt: number;
  capabilityId: string;
  actionFingerprint?: RoleOperationFingerprint;
  outcome: RoleOperationOutcome;
  outcomeFingerprint?: RoleOperationOutcomeFingerprint;
  originExecutionId: string;
}>;

export type RoleCallOperationSupervisionInterventionCommit = Readonly<{
  ok: true;
  status: "committed";
  previousHead: RoleCallLedgerHead;
  head: RoleCallLedgerHead;
  effect: Extract<
    RoleCallCommitEffect,
    { type: "operation_supervision_intervened" }
  >;
}>;

export function createInitialRoleOperationSupervisionState(): RoleOperationSupervisionState {
  return Object.freeze({
    entries: Object.freeze([]),
    interventions: Object.freeze([]),
  });
}

export function assessRoleOperationSupervisionAttempt(input: {
  state: RoleOperationSupervisionState;
  callId: string;
  invocationAttempt: number;
  capabilityId: string;
  actionFingerprint: RoleOperationFingerprint | undefined;
}): RoleOperationSupervisionAttemptDecision {
  return assessRoleOperationSupervisionBatchAttempt({
    state: input.state,
    callId: input.callId,
    invocationAttempt: input.invocationAttempt,
    attempts: [input],
  });
}

export function assessRoleOperationSupervisionBatchAttempt(input: {
  state: RoleOperationSupervisionState;
  callId: string;
  invocationAttempt: number;
  attempts: readonly Readonly<{
    capabilityId: string;
    actionFingerprint?: RoleOperationFingerprint | undefined;
  }>[];
}): RoleOperationSupervisionAttemptDecision {
  const { entries } = input.state;
  const entry = entries[0];
  if (
    !entry ||
    entry.stage === "tracking" ||
    !matchesOperationDecision(entries, input.attempts)
  ) {
    return Object.freeze({ disposition: "execute" });
  }
  // An intervention blocks the whole decision. Use one actual receipt as
  // its anchor even if the next attempt reverses the order of the batch.
  if (entry.stage === "intervened") {
    return Object.freeze({
      disposition: "reject",
      issueCode: "operation_supervision_limit_exceeded",
    });
  }

  const intervention = Object.freeze({
    capabilityId: entry.capabilityId,
    actionFingerprint: entry.actionFingerprint,
    priorOutcome: entry.priorOutcome,
    outcomeFingerprint: entry.outcomeFingerprint,
    originExecutionId: entry.originExecutionId,
    matchingOutcomeCount: entry.matchingOutcomeCount,
    interventionCount: ROLE_OPERATION_INTERVENTION_LIMIT,
    interventionCallId: input.callId,
    interventionInvocationAttempt: input.invocationAttempt,
  });
  const intervenedState = recordIntervention(input.state, intervention);
  const intervenedEntry = intervenedState.entries[0];
  if (intervenedEntry?.stage !== "intervened") {
    throw new Error("role_operation_supervision_intervention_entry_missing");
  }
  return Object.freeze({
    disposition: "intervene",
    state: intervenedState,
    entry: intervenedEntry,
  });
}

/** Re-check the entire admitted group before resuming a parked action. */
export function matchesPendingOperationRepetition(
  state: RoleOperationSupervisionState,
  executions: readonly RoleCapabilityExecution[],
): boolean {
  const pending = executions.find((row) => row.status === "running");
  if (
    !pending ||
    !state.entries.length ||
    state.entries[0]?.stage === "tracking"
  )
    return false;
  return matchesOperationDecision(
    state.entries,
    executions.filter((row) => belongsToPendingInvocation(row, pending)),
  );
}

/** Apply supervision in admission order only once the whole invocation has settled. */
export function projectOperationSupervisionSettlements(
  executions: readonly RoleCapabilityExecution[],
): readonly RoleOperationSupervisionSettlement[] {
  const pending = executions.find(
    (execution) => execution.status === "running",
  );
  const settlements: RoleOperationSupervisionSettlement[] = [];
  for (const execution of executions) {
    if (
      execution.status !== "settled" ||
      belongsToPendingInvocation(execution, pending) ||
      execution.outcome === null
    ) {
      continue;
    }
    settlements.push({
      callId: execution.callId,
      invocationAttempt: execution.invocationAttempt,
      capabilityId: execution.capabilityId,
      ...(execution.actionFingerprint
        ? { actionFingerprint: execution.actionFingerprint }
        : {}),
      outcome: execution.outcome,
      ...(execution.outcomeFingerprint
        ? { outcomeFingerprint: execution.outcomeFingerprint }
        : {}),
      originExecutionId: execution.executionId,
    });
  }
  return settlements;
}

function belongsToPendingInvocation(
  execution: RoleCapabilityExecution,
  pending: RoleCapabilityExecution | undefined,
): boolean {
  if (!pending || execution.callId !== pending.callId) return false;
  return execution.invocationAttempt === pending.invocationAttempt;
}

export function replayRoleOperationSupervisionEvidence(input: {
  settlements: readonly RoleOperationSupervisionSettlement[];
  interventions: readonly RoleOperationSupervisionInterventionRecord[];
}): RoleOperationSupervisionState | undefined {
  const replay = replayOperationDecisions(input.settlements);
  if (!replay || input.interventions.length > 1) return undefined;
  const entries: RoleOperationSupervisionEntry[] = [];
  for (const row of replay.decision) {
    if (
      !row.actionFingerprint ||
      !isRoleOperationOutcomeFingerprintForOutcome(
        row.outcomeFingerprint,
        row.outcome,
      )
    ) {
      // Never match just the fingerprinted subset of a decision.
      return input.interventions.length
        ? undefined
        : createInitialRoleOperationSupervisionState();
    }
    entries.push(
      Object.freeze({
        stage: isRoleOperationTrackingCount(replay.count)
          ? "tracking"
          : "warning",
        capabilityId: row.capabilityId,
        actionFingerprint: row.actionFingerprint,
        priorOutcome: row.outcome,
        outcomeFingerprint: row.outcomeFingerprint,
        originExecutionId: row.originExecutionId,
        matchingOutcomeCount: replay.count,
      }),
    );
  }
  const state = Object.freeze({
    entries: Object.freeze(entries),
    interventions: Object.freeze([]),
  });
  const intervention = input.interventions[0];
  if (!intervention) return state;
  const origin = entries[0];
  if (
    !origin ||
    !isSameRoleOperationIdentity(origin, intervention) ||
    !isRecordedInterventionBoundToOrigin(intervention, origin)
  )
    return undefined;
  return recordIntervention(state, intervention);
}

function recordIntervention(
  current: RoleOperationSupervisionState,
  intervention: RoleOperationSupervisionInterventionRecord,
): RoleOperationSupervisionState {
  const intervenedEntry = Object.freeze({
    stage: "intervened" as const,
    ...intervention,
  });
  return Object.freeze({
    entries: Object.freeze(
      current.entries.map((entry) =>
        isSameRoleOperationIdentity(entry, intervenedEntry)
          ? intervenedEntry
          : entry,
      ),
    ),
    interventions: Object.freeze([...current.interventions, intervention]),
  });
}

export function isSameRoleOperationIdentity(
  left: RoleOperationIdentity,
  right: RoleOperationIdentity,
): boolean {
  return (
    left.capabilityId === right.capabilityId &&
    left.actionFingerprint === right.actionFingerprint
  );
}

export function isRoleOperationFingerprint(
  value: unknown,
): value is RoleOperationFingerprint {
  return (
    typeof value === "string" && ROLE_OPERATION_FINGERPRINT_PATTERN.test(value)
  );
}

export function isRoleOperationOutcomeFingerprintForOutcome(
  value: unknown,
  outcome: RoleOperationOutcome,
): value is RoleOperationOutcomeFingerprint {
  return outcome === "succeeded"
    ? value === "succeeded"
    : typeof value === "string" &&
        ROLE_OPERATION_FAILURE_FINGERPRINT_PATTERN.test(value);
}

export function requireRoleCallOperationSupervisionInterventionCommit(
  commit: RoleCallLedgerCommitResult,
): RoleCallOperationSupervisionInterventionCommit {
  if (!commit.ok || commit.effect.type !== "operation_supervision_intervened") {
    throw new Error("role_operation_supervision_intervention_commit_invalid");
  }
  return commit as RoleCallOperationSupervisionInterventionCommit;
}

export function isRoleOperationTrackingCount(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value < SUPERVISION_LIMITS.repeat.warningAt
  );
}

function isRecordedInterventionBoundToOrigin(
  intervention: RoleOperationSupervisionInterventionRecord,
  origin: RoleOperationSupervisionEntry,
): boolean {
  return (
    origin.stage !== "intervened" &&
    isRecordedOperationWarningCount(origin.matchingOutcomeCount) &&
    intervention.priorOutcome === origin.priorOutcome &&
    intervention.outcomeFingerprint === origin.outcomeFingerprint &&
    intervention.originExecutionId === origin.originExecutionId &&
    intervention.matchingOutcomeCount === origin.matchingOutcomeCount
  );
}
