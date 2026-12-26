import { expect } from "vitest";
import {
  createRoleCallLedger,
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  ROLE_CALL_RESPONSE_MAX_LENGTH,
  ROLE_CALL_RESULT_MAX_LENGTH,
  SUPERVISOR_WORKER_V1_AUTHORITY_SNAPSHOT,
  type RoleCallLedger,
  type RoleCallLedgerCommit,
  type RoleCallLedgerHead,
  type RoleCallPolicy,
  type RoleCapabilityBatchEntry,
} from "../../orchestration/role-calls/index.js";

export const FINGERPRINT_A = `sha256:${"a".repeat(64)}`;
export const FINGERPRINT_B = `sha256:${"b".repeat(64)}`;
export const FAILURE_FINGERPRINT_A = `sha256:${"d".repeat(64)}`;
export const FAILURE_FINGERPRINT_B = `sha256:${"e".repeat(64)}`;

export function createRootCapabilityLedger(): RoleCallLedger {
  return createRoleCallLedger({
    requestId: "root-operation-supervision-request",
    policy: {
      authority: {
        id: "execution-agent-v1",
        version: 1,
        definitionHash: `sha256:${"c".repeat(64)}`,
        rootContractId: "execution_agent",
        availableSubordinateContractIds: ["worker"],
        capabilityAuthorities: ["root", "worker"],
      },
      limits: policyLimits(),
    },
  });
}

export function createDelegatedCapabilityLedger(): RoleCallLedger {
  return createRoleCallLedger({
    requestId: "delegated-operation-supervision-request",
    policy: {
      authority: SUPERVISOR_WORKER_V1_AUTHORITY_SNAPSHOT,
      limits: policyLimits(),
    },
  });
}

function policyLimits(): RoleCallPolicy["limits"] {
  return {
    maxDepth: 4,
    maxCalls: 8,
    maxCapabilityExecutions: 16,
    maxObjectiveChars: ROLE_CALL_OBJECTIVE_MAX_LENGTH,
    maxResultChars: ROLE_CALL_RESULT_MAX_LENGTH,
    maxResponseChars: ROLE_CALL_RESPONSE_MAX_LENGTH,
  };
}

export function observationAttempt(actionFingerprint?: string) {
  return {
    capabilityId: "files.read",
    declaredEffect: "observation" as const,
    intent: "Read the bounded target.",
    controlsJson: '{"path":"news.txt","startLine":1,"endLine":20}',
    ...(actionFingerprint ? { actionFingerprint } : {}),
  };
}

export function mutationAttempt(actionFingerprint?: string) {
  return {
    capabilityId: "files.write",
    declaredEffect: "mutation" as const,
    intent: "Write the bounded target.",
    controlsJson: '{"path":"news.txt","content":"bounded"}',
    ...(actionFingerprint ? { actionFingerprint } : {}),
  };
}

export function mixedAttempt(actionFingerprint?: string) {
  return {
    capabilityId: "files.transform",
    declaredEffect: "mixed" as const,
    intent: "Transform the bounded target.",
    controlsJson: '{"path":"news.txt","content":"bounded"}',
    ...(actionFingerprint ? { actionFingerprint } : {}),
  };
}

export function observationBatchEntries() {
  return [
    {
      ...observationAttempt(FINGERPRINT_A),
      controlsJson: '{"path":"news.txt","startLine":1,"endLine":20}',
    },
    {
      ...observationAttempt(FINGERPRINT_B),
      controlsJson: '{"path":"news.txt","startLine":21,"endLine":40}',
    },
  ] as const;
}

export async function executeBatch(
  ledger: RoleCallLedger,
  entries: readonly [RoleCapabilityBatchEntry, RoleCapabilityBatchEntry] = observationBatchEntries(),
  failureIndex: 0 | 1 = 1,
): Promise<void> {
  const before = ledger.current();
  const call = activeCall(before);
  const begun = await applyCommitted(ledger, {
    authority: "active_role",
    type: "begin_capability_batch",
    callId: call.callId,
    invocationAttempt: call.activationCount,
    entries,
  });
  if (begun.effect.type !== "capability_batch_begun") {
    throw new Error("expected capability batch");
  }
  const receipt = { authority: "runtime", type: "settle_capability_execution", callId: call.callId };
  const partial = await applyCommitted(ledger, {
    ...receipt, executionId: begun.effect.executionIds[failureIndex],
    outcome: "failed", outcomeFingerprint: FAILURE_FINGERPRINT_A,
    summary: "One operation failed.",
    exactResult: capabilityResult("failed"),
  });
  expect(partial.head.state.operationSupervision).toEqual(before.state.operationSupervision);
  await applyCommitted(ledger, {
    ...receipt, executionId: begun.effect.executionIds[1 - failureIndex],
    outcome: "succeeded", outcomeFingerprint: "succeeded",
    summary: "The other operation succeeded.",
    exactResult: capabilityResult("succeeded"),
  });
}

export async function executeSingle(
  ledger: RoleCallLedger,
  attempt:
    | ReturnType<typeof mutationAttempt>
    | ReturnType<typeof observationAttempt>
    | ReturnType<typeof mixedAttempt>,
  outcome: "succeeded" | "failed" = "succeeded",
  outcomeFingerprint: string | null = outcome === "succeeded"
    ? "succeeded"
    : FAILURE_FINGERPRINT_A,
): Promise<string> {
  const before = ledger.current();
  const call = activeCall(before);
  const begun = await applyCommitted(ledger, {
    authority: "active_role",
    type: "begin_capability_execution",
    callId: call.callId,
    invocationAttempt: call.activationCount,
    ...attempt,
  });
  expect(begun.effect.type).toBe("capability_execution_begun");
  if (begun.effect.type !== "capability_execution_begun") {
    throw new Error("expected capability execution");
  }
  await applyCommitted(ledger, {
    authority: "runtime",
    type: "settle_capability_execution",
    callId: call.callId,
    executionId: begun.effect.executionId,
    outcome,
    ...(outcomeFingerprint ? { outcomeFingerprint } : {}),
    summary: "Settled the bounded operation.",
    exactResult: capabilityResult(outcome),
  });
  return begun.effect.executionId;
}

export async function openWorker(ledger: RoleCallLedger, objective: string) {
  const root = activeCall(ledger.current());
  await applyCommitted(ledger, {
    authority: "active_role",
    type: "open_child",
    callerCallId: root.callId,
    roleId: "worker",
    objective,
    workerCapabilityScope: { catalogGroupIds: ["filesystem"] },
  });
}

export async function returnActiveWorker(ledger: RoleCallLedger) {
  const worker = activeCall(ledger.current());
  await applyCommitted(ledger, {
    authority: "runtime",
    type: "return_child",
    callerCallId: worker.parentCallId,
    childCallId: worker.callId,
    outcome: "completed",
    summary: "Completed the bounded operation attempt.",
  });
}

export function activeCall(head: RoleCallLedgerHead) {
  const call = head.state.calls.find(
    (candidate) => candidate.callId === head.state.activeCallId,
  );
  if (!call) throw new Error("active call missing");
  return call;
}

export async function applyCommitted(
  ledger: RoleCallLedger,
  command: unknown,
): Promise<RoleCallLedgerCommit> {
  const result = await ledger.apply({
    expectedHead: ledger.current(),
    command,
  });
  if (!result.ok) throw new Error(JSON.stringify(result));
  expect(result).toMatchObject({ ok: true, status: "committed" });
  return result;
}

function capabilityResult(
  outcome: "succeeded" | "failed",
) {
  return {
    kind: "generic_capability_result_v1" as const,
    authority: "capability_adapter" as const,
    status: "executed" as const,
    ok: outcome === "succeeded",
    payload: {
      outcome,
      summary: "Settled the bounded operation.",
    },
  };
}
