import { expect, test } from "vitest";
import {
  createRoleCallLedger,
  ROLE_CALL_OBJECTIVE_MAX_LENGTH,
  ROLE_CALL_RESPONSE_MAX_LENGTH,
  ROLE_CALL_RESULT_MAX_LENGTH,
  validateRoleCallCandidate,
  type RoleCallLedger,
  type RoleCapabilitySettlement,
} from "../orchestration/role-calls/index.js";
import {
  captureRoleCallLedgerCheckpoint,
  restoreRoleCallLedgerCheckpoint,
} from "../orchestration/role-calls/checkpoint.js";
import {
  buildExecutionCapabilityResultMessage,
  buildExecutionCapabilityResultSource,
} from "../steps/execution-agent/capability-result-context.js";
import {
  applyCommitted,
  createRootCapabilityLedger,
  executeSingle,
  FINGERPRINT_A,
  FINGERPRINT_B,
  observationAttempt,
} from "./support/role-operation-ledger-fixture.js";

const requestId = "mixed-batch";
const policy = {
  limits: {
    maxDepth: 4,
    maxCalls: 8,
    maxCapabilityExecutions: 16,
    maxObjectiveChars: ROLE_CALL_OBJECTIVE_MAX_LENGTH,
    maxResultChars: ROLE_CALL_RESULT_MAX_LENGTH,
    maxResponseChars: ROLE_CALL_RESPONSE_MAX_LENGTH,
  },
};
const entries = (["observation", "mutation", "mixed"] as const).map((declaredEffect, i) => ({
  capabilityId: "example." + declaredEffect,
  declaredEffect,
  controlsJson: "{}",
  actionFingerprint: "sha256:" + String(i).repeat(64),
}));

async function beginGroup(owner: "root" | "worker") {
  const ledger = createRoleCallLedger({ requestId, policy });
  const transactions = ledger.transactions!;
  expect((await transactions.createRoot({ expectedHead: ledger.current() })).ok).toBe(true);
  if (owner === "worker") {
    expect((await transactions.openChild({
      expectedHead: ledger.current(),
      callerCallId: "call-1",
      roleId: "worker",
      objective: "Perform independent operations.",
    })).ok).toBe(true);
  }
  const callId = ledger.current().state.activeCallId!;
  const begun = await transactions.beginCapabilityBatch({
    expectedHead: ledger.current(), callId, entries, invocationAttempt: 1,
  });
  if (!begun.ok) throw new Error(begun.issueCode);
  const executions = begun.commit.head.state.capabilityExecutions;
  expect(executions.map((item) => item.declaredEffect)).toEqual(["observation", "mutation", "mixed"]);
  const settlements = executions.map(({ executionId }, index): RoleCapabilitySettlement => ({
    executionId,
    outcome: index === 2 ? "failed" : "succeeded",
    outcomeFingerprint: index === 2 ? "sha256:" + "f".repeat(64) : "succeeded",
    exactResult: {
      kind: "generic_capability_result_v1",
      authority: "capability_adapter",
      status: "executed",
      ok: index !== 2,
      payload: { executionId },
    },
  }));
  return { ledger, callId, settlements };
}

function settle(ledger: RoleCallLedger, callId: string, receipt: RoleCapabilitySettlement) {
  return ledger.transactions!.settleCapabilityExecution({
    expectedHead: ledger.current(), callId, ...receipt,
  });
}

test("rejects malformed entries and repeated actions before admitting any member", async () => {
  const ledger = createRoleCallLedger({ requestId, policy });
  expect((await ledger.transactions!.createRoot({ expectedHead: ledger.current() })).ok).toBe(true);
  const expectedHead = ledger.current();
  const missingEntry = entries.slice();
  delete missingEntry[1];
  for (const invalid of [missingEntry, [entries[0], entries[1], entries[1]]]) {
    const rejected = await ledger.apply({
      expectedHead,
      command: {
        authority: "active_role", type: "begin_capability_batch",
        callId: "call-1", invocationAttempt: 1, entries: invalid,
      },
    });
    expect(rejected).toMatchObject({ ok: false, code: "invalid_command" });
    expect(ledger.current()).toBe(expectedHead);
  }
});

test.each(["root", "worker"] as const)("records %s receipts immediately and resumes once in admission order", async (owner) => {
  const { ledger, callId, settlements } = await beginGroup(owner);
  const checkpoint = captureRoleCallLedgerCheckpoint(ledger);
  const restored = restoreRoleCallLedgerCheckpoint(checkpoint, { requestId, policy });
  const [read, write, failed] = settlements;
  expect((await settle(restored, callId, failed!)).ok).toBe(true);
  const partial = restored.current();
  expect(partial.state.calls.at(-1)).toMatchObject({ status: "waiting_for_capability", activationCount: 1 });
  expect(partial.state.capabilityExecutions).toMatchObject([
    { status: "running" }, { status: "running" }, { status: "settled", ...failed },
  ]);
  expect(validateRoleCallCandidate(partial)).toEqual([]);

  expect((await settle(restored, callId, read!)).ok).toBe(true);
  expect(restored.current().state.calls.at(-1)).toMatchObject({ status: "waiting_for_capability", activationCount: 1 });
  expect((await settle(restored, callId, write!)).ok).toBe(true);
  const completed = restored.current();
  expect(completed.revision).toBe(checkpoint.revision + 3);
  expect(completed.state.calls.at(-1)).toMatchObject({ status: "active", activationCount: 2 });
  expect(completed.state.capabilityExecutions).toMatchObject(settlements);
  // Every operation contributes once, in admission order.
  expect(completed.state.operationSupervision.entries).toMatchObject([
    { originExecutionId: read!.executionId, priorOutcome: "succeeded" },
    { originExecutionId: write!.executionId, priorOutcome: "succeeded" },
    { originExecutionId: failed!.executionId, priorOutcome: "failed" },
  ]);
  expect(validateRoleCallCandidate(completed)).toEqual([]);

  // Compare the restored out-of-order run with uninterrupted, in-order completion.
  for (const receipt of settlements) {
    expect((await settle(ledger, callId, receipt)).ok).toBe(true);
  }
  expect(completed.revision).toBe(ledger.current().revision);
  expect(completed.state).toEqual(ledger.current().state);
});

test("rejects duplicate, cross-call, incompatible and incomplete receipts without losing admitted results", async () => {
  const { ledger, callId, settlements } = await beginGroup("worker");
  const [read, write, failed] = settlements;
  expect((await settle(ledger, callId, write!)).ok).toBe(true);
  const partial = ledger.current();
  expect((await settle(ledger, callId, write!)).ok).toBe(false);
  expect((await settle(ledger, "call-1", read!)).ok).toBe(false);
  expect((await settle(ledger, callId, { ...read!, outcomeFingerprint: "invalid" })).ok).toBe(false);
  expect(await ledger.apply({
    expectedHead: partial,
    command: { authority: "runtime", type: "settle_capability_execution", callId,
      executionId: failed!.executionId, outcome: "failed" },
  })).toMatchObject({ ok: false, code: "invalid_command" });
  expect(ledger.current()).toBe(partial);
  expect((await settle(ledger, callId, read!)).ok).toBe(true);
  expect((await settle(ledger, callId, failed!)).ok).toBe(true);
  expect((await settle(ledger, callId, failed!)).ok).toBe(false);
  expect(ledger.current().state.calls.at(-1)?.activationCount).toBe(2);
});

async function oldCheckpoint(repetitions = 1, partial = false) {
  const { ledger, callId, settlements } = await beginGroup("root");
  for (let i = 0; i < repetitions; i++) {
    const group = ledger.current().state.capabilityExecutions.slice(-3);
    for (const [index, row] of settlements.entries()) {
      expect((await settle(ledger, callId, { ...row, executionId: group[index]!.executionId })).ok).toBe(true);
    }
    const begun = await ledger.transactions!.beginCapabilityBatch({
      expectedHead: ledger.current(), callId, invocationAttempt: i + 2,
      // Stage a distinct pending group before reconstructing the old admission below.
      entries: i === 2 ? entries.map(entry => ({ ...entry, actionFingerprint: "sha256:" + "a".repeat(64) })) : entries,
    });
    if (!begun.ok) throw new Error(begun.issueCode);
  }
  if (partial) {
    const sibling = ledger.current().state.capabilityExecutions.at(-2)!;
    expect((await settle(ledger, callId, { ...settlements[1]!, executionId: sibling.executionId })).ok).toBe(true);
  }
  const checkpoint = captureRoleCallLedgerCheckpoint(ledger);
  const previous = structuredClone(checkpoint);
  const { capabilityExecutions, operationSupervision } = previous.state;
  // After each old reset only the last group's failed third action was tracked.
  Object.assign(operationSupervision, { entries: [
    { ...operationSupervision.entries[2], stage: "tracking", matchingOutcomeCount: 1 },
  ] });
  capabilityExecutions.forEach((row, i) => {
    Object.assign(row, { observedEffect: row.status === "running" ? null : ["observation", "mutation", "none"][i % 3] });
  });
  return { previous, checkpoint };
}

test("restores an old generated fallback for all roles without changing its saved identity", async () => {
  const { previous } = await oldCheckpoint();
  const saved = previous.state.capabilityExecutions[0]!;
  const payload = { outcome: "succeeded", observedEffect: "observation", content: "Existing result" };
  Object.assign(saved.exactResult!, { payload });
  const restored = restoreRoleCallLedgerCheckpoint(previous, { requestId, policy });
  const head = restored.current();
  const row = head.state.capabilityExecutions[0]!;
  expect(row.exactResult).toMatchObject({ payload: { outcome: "succeeded", content: "Existing result" } });
  expect(JSON.stringify(row)).not.toContain("observedEffect");
  const source = buildExecutionCapabilityResultSource(head, row);
  expect(JSON.parse(JSON.parse(source.content).content).result.adapterResult).toEqual(saved.exactResult);
  expect(captureRoleCallLedgerCheckpoint(restored).state.capabilityExecutions[0]).toEqual(saved);
});

test("restores verified pre-reset fingerprints through a second park without exposing old labels", async () => {
  const { previous, checkpoint } = await oldCheckpoint();
  const serialized = JSON.stringify(previous);
  const restored = restoreRoleCallLedgerCheckpoint(previous, { requestId, policy });
  expect(JSON.stringify(previous)).toBe(serialized);
  const parkedAgain = captureRoleCallLedgerCheckpoint(restored);
  const twice = restoreRoleCallLedgerCheckpoint(JSON.parse(JSON.stringify(parkedAgain)), { requestId, policy });
  for (const ledger of [restored, twice]) {
    const head = ledger.current();
    expect(head.state).toEqual(checkpoint.state);
    expect(validateRoleCallCandidate(head)).toEqual([]);
    const row = head.state.capabilityExecutions[1]!;
    const source = buildExecutionCapabilityResultSource(head, row);
    const original = JSON.parse(JSON.parse(source.content).content);
    expect(original.result).toMatchObject({ observedEffect: "mutation", adapterResult: row.exactResult });
    for (const mode of ["model", "compactor"] as const) {
      const message = buildExecutionCapabilityResultMessage(head, row, mode);
      expect(message.content).not.toContain("observedEffect");
      expect(JSON.parse(message.content).result.adapterResult).toEqual(row.exactResult);
    }
  }
});

test("does not rebuild from an invalid old receipt or silently discard forged supervision", async () => {
  const { previous } = await oldCheckpoint();
  for (const invalidate of [
    (state: typeof previous.state) => Object.assign(state.capabilityExecutions[1]!, { observedEffect: "unknown" }),
    (state: typeof previous.state) => Object.assign(state.capabilityExecutions.at(-1)!, { observedEffect: "none" }),
    (state: typeof previous.state) => Object.assign(state.operationSupervision.entries[0]!, { matchingOutcomeCount: 2 }),
  ]) {
    const copy = structuredClone(previous);
    invalidate(copy.state);
    expect(() => restoreRoleCallLedgerCheckpoint(copy, { requestId, policy })).toThrow("role_call_checkpoint_state_invalid");
  }
});

test.each([false, true])("rechecks the full legacy group, including any settled sibling (partial=%s)", async partial => {
  const { previous } = await oldCheckpoint(3, partial);
  const next = previous.state.capabilityExecutions.slice(-3);
  // Both running members match, but the remaining sibling still differs.
  for (const i of [0, 2]) Object.assign(next[i]!, { actionFingerprint: entries[i]!.actionFingerprint });
  const restored = restoreRoleCallLedgerCheckpoint(previous, { requestId, policy });
  expect(restored.current().state.operationSupervision.entries).toMatchObject([
    { stage: "warning" }, { stage: "warning" }, { stage: "warning" },
  ]);
  const parkedAgain = captureRoleCallLedgerCheckpoint(restored);
  const twice = restoreRoleCallLedgerCheckpoint(parkedAgain, { requestId, policy });
  expect(twice.current().state).toEqual(restored.current().state);
  Object.assign(next[1]!, { actionFingerprint: entries[1]!.actionFingerprint });
  expect(() => restoreRoleCallLedgerCheckpoint(previous, { requestId, policy })).toThrow("role_call_checkpoint_state_invalid");
});

async function oldInterventionCheckpoint(count: number, settledOther: boolean) {
  const ledger = createRootCapabilityLedger();
  await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
  for (let i = 0; i < count; i++) await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
  const { stage: _stage, ...origin } = ledger.current().state.operationSupervision.entries[0]!;
  if (settledOther) await executeSingle(ledger, observationAttempt(FINGERPRINT_B));
  await applyCommitted(ledger, {
    authority: "active_role",
    type: "begin_capability_execution",
    callId: "call-1",
    invocationAttempt: ledger.current().state.calls[0]!.activationCount,
    ...observationAttempt("sha256:" + "c".repeat(64)),
  });
  const checkpoint = structuredClone(captureRoleCallLedgerCheckpoint(ledger));
  const { calls, capabilityExecutions, operationSupervision } = checkpoint.state;
  // The old guard consumed an activation before the next decision and retained
  // the intervened entry even after another operation succeeded.
  const record = { ...origin, interventionCount: 1, interventionCallId: "call-1", interventionInvocationAttempt: count + 1 };
  Object.assign(operationSupervision, {
    entries: [{ ...record, stage: "intervened" }, ...(settledOther ? operationSupervision.entries : [])],
    interventions: [record],
  });
  Object.assign(calls[0]!, { activationCount: calls[0]!.activationCount + 1 });
  Object.assign(checkpoint, { revision: checkpoint.revision + 1 });
  for (const row of capabilityExecutions) {
    Object.assign(row, {
      invocationAttempt: row.invocationAttempt > count ? row.invocationAttempt + 1 : row.invocationAttempt,
      observedEffect: row.status === "running" ? null : "observation",
    });
  }
  return { checkpoint, expected: { requestId: checkpoint.state.requestId, policy: checkpoint.policy } };
}

test.each([2, 3])("preserves a bound legacy intervention after %i repeats until a different decision settles", async count => {
  const { checkpoint, expected } = await oldInterventionCheckpoint(count, false);
  const restored = restoreRoleCallLedgerCheckpoint(checkpoint, expected);
  expect(restored.current().state.operationSupervision).toEqual(checkpoint.state.operationSupervision);
  const parked = captureRoleCallLedgerCheckpoint(restored);
  expect(restoreRoleCallLedgerCheckpoint(parked, expected).current().state).toEqual(restored.current().state);
  Object.assign(checkpoint.state.capabilityExecutions.at(-1)!, { actionFingerprint: FINGERPRINT_A });
  expect(() => restoreRoleCallLedgerCheckpoint(checkpoint, expected)).toThrow("role_call_checkpoint_state_invalid");
});

test("verifies an expired cumulative intervention before dropping it from a legacy approval", async () => {
  const { checkpoint, expected } = await oldInterventionCheckpoint(3, true);
  const restored = restoreRoleCallLedgerCheckpoint(checkpoint, expected);
  expect(restored.current().state.operationSupervision).toMatchObject({
    entries: [{ actionFingerprint: FINGERPRINT_B, stage: "tracking", matchingOutcomeCount: 1 }],
    interventions: [],
  });
  for (const change of [
    { originExecutionId: checkpoint.state.capabilityExecutions[0]!.executionId },
    { interventionCallId: "missing" },
    { interventionInvocationAttempt: 5 },
  ]) {
    const forged = structuredClone(checkpoint);
    const { entries, interventions } = forged.state.operationSupervision;
    Object.assign(entries[0]!, change);
    Object.assign(interventions[0]!, change);
    expect(() => restoreRoleCallLedgerCheckpoint(forged, expected)).toThrow("role_call_checkpoint_state_invalid");
  }
});
