import { afterEach, beforeEach, expect, test } from "vitest";
import { buildImmediateOperationSupervisionEvidenceMessage } from "../context/operation-supervision-evidence.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  projectImmediateRoleOperationSupervisionNotices,
  validateRoleCallCandidate,
  type RoleCallLedger,
  type RoleCapabilityBatchEntry,
} from "../orchestration/role-calls/index.js";
import {
  activeCall, applyCommitted, createRootCapabilityLedger, executeBatch, executeSingle,
  createDelegatedCapabilityLedger, openWorker, returnActiveWorker,
  FINGERPRINT_A, FINGERPRINT_B, mixedAttempt, mutationAttempt, observationAttempt,
} from "./support/role-operation-ledger-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const A = observationAttempt(FINGERPRINT_A);
const B = mutationAttempt(FINGERPRINT_B);
const C = mixedAttempt(`sha256:${"c".repeat(64)}`);

async function start() {
  const ledger = createRootCapabilityLedger();
  await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
  return ledger;
}

function notices(ledger: RoleCallLedger) {
  const head = ledger.current();
  expect(validateRoleCallCandidate(head)).toEqual([]);
  return projectImmediateRoleOperationSupervisionNotices(head, activeCall(head));
}

function attempt(ledger: RoleCallLedger, ...entries: RoleCapabilityBatchEntry[]) {
  const expectedHead = ledger.current();
  const call = activeCall(expectedHead);
  const input = { expectedHead, callId: call.callId, invocationAttempt: call.activationCount };
  return entries.length === 1
    ? ledger.transactions!.beginCapabilityExecution({ ...input, ...entries[0]! })
    : ledger.transactions!.beginCapabilityBatch({ ...input, entries });
}

test("a blocked read can be requested again after different work and a fresh read of a different range", async () => {
  const ledger = await start();
  for (let count = 0; count < 3; count++) await executeSingle(ledger, A);
  expect(notices(ledger)).toMatchObject([{ stage: "warning", actionFingerprint: FINGERPRINT_A }]);
  expect(await attempt(ledger, A)).toMatchObject({ ok: true, commit: { effect: { type: "operation_supervision_intervened" } } });
  expect(notices(ledger)).toMatchObject([{ stage: "intervention", actionFingerprint: FINGERPRINT_A }]);
  await executeSingle(ledger, B);
  await executeSingle(ledger, {
    ...observationAttempt(C.actionFingerprint),
    controlsJson: '{"path":"news.txt","startLine":21,"endLine":40}',
  });
  await executeSingle(ledger, A);
  expect(notices(ledger)).toEqual([]);
  expect(ledger.current().state.capabilityExecutions).toHaveLength(6);
  expect(ledger.current().state.operationSupervision.interventions).toEqual([]);
});

test.each([
  { sequence: "AB", period: [A, B] },
  { sequence: "ABC", period: [A, B, C] },
])("warns after three whole $sequence cycles and intervenes on the next A", async ({ period }) => {
  const ledger = await start();
  let lastA = "";
  for (let cycle = 0; cycle < 3; cycle++) {
    for (const entry of period) {
      expect(notices(ledger)).toEqual([]);
      const id = await executeSingle(ledger, entry);
      if (entry === A) lastA = id;
    }
  }
  const expected = { actionFingerprint: FINGERPRINT_A, matchingOutcomeCount: 3, originExecutionId: lastA };
  expect(notices(ledger)).toMatchObject([{ stage: "warning", ...expected }]);
  const before = ledger.current();
  expect(await attempt(ledger, A)).toMatchObject({
    ok: true, commit: { effect: { type: "operation_supervision_intervened", ...expected } },
  });
  const after = ledger.current();
  expect(notices(ledger)).toMatchObject([{ stage: "intervention", ...expected }]);
  expect(after.state.capabilityExecutions).toEqual(before.state.capabilityExecutions);
  expect(await attempt(ledger, A)).toMatchObject({ ok: false, issueCode: "operation_supervision_limit_exceeded" });
  expect(ledger.current()).toBe(after);
});

test("a different outcome in the middle of a period prevents a false cycle", async () => {
  const ledger = await start();
  for (const outcome of ["succeeded", "failed", "succeeded"] as const) {
    await executeSingle(ledger, A);
    await executeSingle(ledger, B, outcome);
  }
  expect(notices(ledger)).toEqual([]);
  await executeSingle(ledger, A);
  expect(ledger.current().state.capabilityExecutions).toHaveLength(7);
});

test("reordering a mixed batch keeps the outcomes paired with their actions and cannot evade the guard", async () => {
  const ledger = await start();
  await executeBatch(ledger, [A, B], 1);
  await executeBatch(ledger, [B, A], 0);
  expect(notices(ledger)).toEqual([]);
  await executeBatch(ledger, [A, B], 1);
  expect(notices(ledger)).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: "warning", actionFingerprint: FINGERPRINT_A, priorOutcome: "succeeded" }),
    expect.objectContaining({ stage: "warning", actionFingerprint: FINGERPRINT_B, priorOutcome: "failed" }),
  ]));
  const before = ledger.current();
  expect(await attempt(ledger, B, A)).toMatchObject({
    ok: true, commit: { effect: { type: "operation_supervision_intervened" } },
  });
  const after = ledger.current();
  expect(after.state.capabilityExecutions).toEqual(before.state.capabilityExecutions);
  expect(await attempt(ledger, A, B)).toMatchObject({ ok: false, issueCode: "operation_supervision_limit_exceeded" });
  expect(ledger.current()).toBe(after);
});

test("indices alone cannot make opposite results match a reordered group", async () => {
  const ledger = await start();
  await executeBatch(ledger, [A, B], 1);
  await executeBatch(ledger, [B, A], 1);
  await executeBatch(ledger, [A, B], 1);
  expect(notices(ledger)).toEqual([]);
  await executeBatch(ledger, [A, B], 1);
});

test("two single decisions cannot be flattened into one batch with the same actions and outcomes", async () => {
  const ledger = await start();
  await executeBatch(ledger, [A, B]);
  await executeSingle(ledger, A);
  await executeSingle(ledger, B, "failed");
  await executeBatch(ledger, [A, B]);
  expect(notices(ledger)).toEqual([]);
  await executeBatch(ledger, [A, B]);
  expect(notices(ledger)).toEqual([]);
});

test("a cycle can start with an entire mixed group and end with a single operation", async () => {
  const ledger = await start();
  for (let i = 0; i < 3; i++) {
    await executeBatch(ledger, [A, B]);
    expect(notices(ledger)).toEqual([]);
    await executeSingle(ledger, C);
  }
  expect(notices(ledger)).toEqual(expect.arrayContaining([
    expect.objectContaining({ stage: "warning", originExecutionId: "capability-execution-7" }),
    expect.objectContaining({ stage: "warning", originExecutionId: "capability-execution-8" }),
  ]));
  expect(await attempt(ledger, B, A)).toMatchObject({
    ok: true, commit: { effect: { type: "operation_supervision_intervened" } },
  });
  expect(ledger.current().state.capabilityExecutions).toHaveLength(9);
});

test.each(["subset", "overlap"] as const)("a blocked group leaves a different %s decision available", async kind => {
  const ledger = await start();
  for (let i = 0; i < 3; i++) await executeBatch(ledger, [A, B]);
  expect(notices(ledger)).toHaveLength(2);
  expect(await attempt(ledger, A, B)).toMatchObject({
    ok: true, commit: { effect: { type: "operation_supervision_intervened" } },
  });
  if (kind === "subset") await executeSingle(ledger, A);
  else await executeBatch(ledger, [A, C]);
  expect(notices(ledger)).toEqual([]);
  expect(ledger.current().state.capabilityExecutions).toHaveLength(kind === "subset" ? 7 : 8);
});

test("the cycle compares positions, including a repeated action inside the same period", async () => {
  const ledger = await start();
  for (const decision of [A, A, B, A, A, B, A, A, B]) {
    expect(notices(ledger)).toEqual([]);
    await executeSingle(ledger, decision);
  }
  expect(notices(ledger)).toMatchObject([
    { stage: "warning", originExecutionId: "capability-execution-7", matchingOutcomeCount: 3 },
  ]);
});

test("a four-decision sequence stays outside the short-cycle guard", async () => {
  const ledger = await start();
  const D = observationAttempt("sha256:" + "d".repeat(64));
  for (let i = 0; i < 3; i++) {
    for (const decision of [A, B, C, D]) {
      await executeSingle(ledger, decision);
      expect(notices(ledger)).toEqual([]);
    }
  }
  await executeSingle(ledger, A);
});

test("a single warning cannot block a larger batch or track only part of it", async () => {
  const ledger = await start();
  for (let i = 0; i < 3; i++) await executeSingle(ledger, A);
  expect(notices(ledger)).toHaveLength(1);
  for (let i = 0; i < 3; i++) {
    await executeBatch(ledger, [A, mixedAttempt()]);
    expect(notices(ledger)).toEqual([]);
    expect(ledger.current().state.operationSupervision.entries).toEqual([]);
  }
  await executeSingle(ledger, A);
});

test("completing another worker's cycle cannot expose their evidence before attempting the same decision", async () => {
  const ledger = createDelegatedCapabilityLedger();
  await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
  await openWorker(ledger, "Observe the first target.");
  for (const decision of [A, B, A, B, A]) await executeSingle(ledger, decision);
  await returnActiveWorker(ledger);
  await openWorker(ledger, "Work on a different target.");
  await executeSingle(ledger, B);
  const before = ledger.current();
  expect(notices(ledger)).toEqual([]);
  expect(buildImmediateOperationSupervisionEvidenceMessage(before, activeCall(before))).toBeUndefined();
  expect(await attempt(ledger, A)).toMatchObject({
    ok: true, commit: { effect: { type: "operation_supervision_intervened" } },
  });
  expect(notices(ledger)).toMatchObject([
    { stage: "intervention", originExecutionId: "capability-execution-5" },
  ]);
});
