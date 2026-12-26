import { isDeepStrictEqual } from "node:util";
import { isValidOperationSupervisionIntervention } from "./candidate-validation.js";
import type { RoleCallPolicy, RoleCallState } from "./contracts.js";
import {
  isRoleOperationOutcomeFingerprintForOutcome,
  isSameRoleOperationIdentity,
  projectOperationSupervisionSettlements,
  replayRoleOperationSupervisionEvidence,
  type RoleOperationSupervisionEntry,
} from "./operation-supervision.js";
import { isRoleOperationSupervisionState } from "./operation-supervision-state-validation.js";
import { SUPERVISION_LIMITS } from "./supervision-thresholds.js";

function invalid(): never {
  throw new Error("role_call_checkpoint_state_invalid");
}

/** Validate cumulative per-action counters only at the old approval boundary. */
export function restoreLegacyOperationSupervision(
  state: RoleCallState,
  policy: RoleCallPolicy,
  previousResets: ReadonlySet<string>,
): RoleCallState {
  const saved = state.operationSupervision;
  if (!isRoleOperationSupervisionState(saved)) invalid();
  // A partially settled group contributed neither outcomes nor resets.
  const settlements = projectOperationSupervisionSettlements(state.capabilityExecutions);
  const entries = new Map<string, RoleOperationSupervisionEntry>();
  for (const row of settlements) {
    if (previousResets.has(row.originExecutionId)) {
      entries.clear();
      continue;
    }
    const { capabilityId, actionFingerprint, outcomeFingerprint, originExecutionId } = row;
    if (!actionFingerprint || !outcomeFingerprint) continue;
    if (!isRoleOperationOutcomeFingerprintForOutcome(outcomeFingerprint, row.outcome)) invalid();
    const key = JSON.stringify([capabilityId, actionFingerprint]);
    const previous = entries.get(key);
    if (previous?.stage === "warning") invalid();
    const matchingOutcomeCount = previous?.outcomeFingerprint === outcomeFingerprint
      ? previous.matchingOutcomeCount + 1
      : 1;
    entries.set(key, {
      capabilityId, actionFingerprint, outcomeFingerprint, originExecutionId,
      priorOutcome: row.outcome,
      matchingOutcomeCount,
      stage: matchingOutcomeCount === SUPERVISION_LIMITS.repeat.warningAt ? "warning" : "tracking",
    });
  }

  for (const intervention of saved.interventions) {
    const key = JSON.stringify([intervention.capabilityId, intervention.actionFingerprint]);
    const entry = entries.get(key);
    const origin = settlements.find(row => row.originExecutionId === intervention.originExecutionId);
    if (!entry || !origin ||
      entry.originExecutionId !== intervention.originExecutionId ||
      entry.priorOutcome !== intervention.priorOutcome ||
      entry.outcomeFingerprint !== intervention.outcomeFingerprint ||
      entry.matchingOutcomeCount !== intervention.matchingOutcomeCount ||
      (origin.callId === intervention.interventionCallId &&
        origin.invocationAttempt >= intervention.interventionInvocationAttempt) ||
      !isValidOperationSupervisionIntervention(state, policy, intervention)) invalid();
    entries.set(key, { stage: "intervened", ...intervention });
  }
  if (!isDeepStrictEqual([...entries.values()], saved.entries)) invalid();

  // The original admission had to be legal under the saved guard as well.
  const pending = state.capabilityExecutions.find(row => row.status === "running")!;
  for (const row of state.capabilityExecutions) {
    if (row.callId !== pending.callId || row.invocationAttempt !== pending.invocationAttempt) continue;
    const entry = entries.get(JSON.stringify([row.capabilityId, row.actionFingerprint]));
    if (entry && entry.stage !== "tracking") invalid();
  }

  // Only a still-active, identical decision can carry its intervention forward.
  const current = replayRoleOperationSupervisionEvidence({ settlements, interventions: [] });
  if (!current) invalid();
  const anchor = current.entries[0];
  const intervention = saved.interventions.find(record =>
    anchor && isSameRoleOperationIdentity(anchor, record) &&
    record.originExecutionId === anchor.originExecutionId &&
    record.matchingOutcomeCount === anchor.matchingOutcomeCount &&
    !settlements.some(row => row.callId === record.interventionCallId &&
      row.invocationAttempt > record.interventionInvocationAttempt));
  const operationSupervision = intervention
    ? replayRoleOperationSupervisionEvidence({ settlements, interventions: [intervention] })
    : current;
  if (!operationSupervision) invalid();
  return { ...state, operationSupervision };
}
