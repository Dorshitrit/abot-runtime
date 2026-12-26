import { resetRoleCapabilitySelectionSupervisionState } from "../capability-selection-supervision.js";
import {
  type BeginRoleCapabilityBatchCommand,
  type RoleCallPolicy,
  type RoleCallState,
  type RoleCallTransitionResult,
  type RoleCapabilityBatchEntry,
} from "../contracts.js";
import { assessRoleOperationSupervisionBatchAttempt } from "../operation-supervision.js";
import { commit, reject } from "../reducer-primitives.js";
import { findActiveCapabilityCaller } from "./active-capability-caller.js";
import { replaceCall } from "./call-frame-state.js";
import {
  createRunningCapabilityExecution,
  nextCapabilityExecutionId,
} from "./capability-execution-state.js";
import { hasDuplicateOperationIdentities, hasValidCapabilityInvocation } from "./capability-invocation.js";
import { commitOperationSupervisionIntervention } from "./operation-supervision-intervention.js";

export function beginCapabilityBatch(
  state: RoleCallState,
  command: BeginRoleCapabilityBatchCommand,
  policy: RoleCallPolicy,
): RoleCallTransitionResult {
  const { callId, invocationAttempt, entries } = command;
  const call = findActiveCapabilityCaller({ state, policy, callId });
  if (!call) {
    return reject(state, "capability_caller_invalid");
  }
  if (call.activationCount !== invocationAttempt) {
    return reject(state, "capability_invocation_mismatch");
  }
  if (!hasRunnableCapabilityBatchEntries(entries)) {
    return reject(state, "invalid_command");
  }
  const supervisionDecision = assessRoleOperationSupervisionBatchAttempt({
    state: state.operationSupervision,
    callId,
    invocationAttempt,
    attempts: entries,
  });
  if (supervisionDecision.disposition === "reject") {
    return reject(state, supervisionDecision.issueCode);
  }
  if (supervisionDecision.disposition === "intervene") {
    return commitOperationSupervisionIntervention({
      state,
      call,
      invocationAttempt,
      operationSupervision: supervisionDecision.state,
      entry: supervisionDecision.entry,
    });
  }
  if (
    state.capabilityExecutions.length + entries.length >
    policy.limits.maxCapabilityExecutions
  ) {
    return reject(state, "capability_execution_limit_exceeded");
  }

  const executions = entries.map((entry, index) =>
    createRunningCapabilityExecution({
      executionId: nextCapabilityExecutionId(state, index),
      callId,
      invocationAttempt,
      capabilityId: entry.capabilityId,
      ...(entry.declaredEffect ? { declaredEffect: entry.declaredEffect } : {}),
      ...(entry.intent !== undefined ? { intent: entry.intent } : {}),
      controlsJson: entry.controlsJson,
      actionFingerprint: entry.actionFingerprint,
    }),
  );
  const executionIds = Object.freeze(
    executions.map((execution) => execution.executionId),
  );
  return commit(
    {
      ...state,
      capabilityExecutionSequence:
        state.capabilityExecutionSequence + executions.length,
      capabilitySelectionSupervision:
        resetRoleCapabilitySelectionSupervisionState(),
      calls: replaceCall(state.calls, {
        ...call,
        status: "waiting_for_capability",
      }),
      capabilityExecutions: [...state.capabilityExecutions, ...executions],
    },
    {
      type: "capability_batch_begun",
      callId,
      executionIds,
    },
  );
}

function hasRunnableCapabilityBatchEntries(
  entries: readonly RoleCapabilityBatchEntry[],
): boolean {
  if (!Array.isArray(entries)) return false;
  if (entries.length < 2) return false;
  if (hasDuplicateOperationIdentities(entries)) return false;
  return entries.every(hasValidCapabilityInvocation);
}
