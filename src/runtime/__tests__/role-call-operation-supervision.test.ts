import { afterEach, beforeEach, describe, expect, test } from "vitest";

import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import {
  assessRoleOperationSupervisionAttempt,
  requireRoleCallOperationSupervisionInterventionCommit,
  validateRoleCallCandidate,
} from "../orchestration/role-calls/index.js";
import {
  activeCall, applyCommitted, createDelegatedCapabilityLedger, createRootCapabilityLedger,
  executeBatch, executeSingle, mixedAttempt, mutationAttempt, observationAttempt,
  observationBatchEntries, openWorker, returnActiveWorker,
  FAILURE_FINGERPRINT_A, FAILURE_FINGERPRINT_B, FINGERPRINT_A, FINGERPRINT_B,
} from "./support/role-operation-ledger-fixture.js";

beforeEach(() => {
  configureDebugLogger({ enabled: false });
});

afterEach(() => {
  resetDebugLoggerConfig();
});

describe("canonical operation supervision", () => {
  test("warns after three matching successes, intervenes without execution, then rejects insistence", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });

    const firstExecutionId = await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    expect(ledger.current().state.operationSupervision.entries).toEqual([
      {
        stage: "tracking",
        capabilityId: "files.read",
        actionFingerprint: FINGERPRINT_A,
        priorOutcome: "succeeded",
        outcomeFingerprint: "succeeded",
        originExecutionId: firstExecutionId,
        matchingOutcomeCount: 1,
      },
    ]);
    expect(ledger.current().state.operationSupervision.interventions).toEqual([]);

    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", matchingOutcomeCount: 2, originExecutionId: "capability-execution-2" },
    ]);
    const thirdExecutionId = await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    expect(ledger.current().state.operationSupervision.entries).toEqual([
      {
        stage: "warning",
        capabilityId: "files.read",
        actionFingerprint: FINGERPRINT_A,
        priorOutcome: "succeeded",
        outcomeFingerprint: "succeeded",
        originExecutionId: thirdExecutionId,
        matchingOutcomeCount: 3,
      },
    ]);

    const beforeIntervention = ledger.current();
    const previousExecutionCount =
      beforeIntervention.state.capabilityExecutions.length;
    const call = activeCall(beforeIntervention);
    const result = await ledger.transactions!.beginCapabilityExecution({
      expectedHead: beforeIntervention,
      callId: call.callId,
      invocationAttempt: call.activationCount,
      ...observationAttempt(FINGERPRINT_A),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.issueCode);
    const intervention = requireRoleCallOperationSupervisionInterventionCommit(
      result.commit,
    );
    expect(intervention.effect).toEqual({
      type: "operation_supervision_intervened",
      callId: call.callId,
      invocationAttempt: call.activationCount,
      capabilityId: "files.read",
      actionFingerprint: FINGERPRINT_A,
      priorOutcome: "succeeded",
      outcomeFingerprint: "succeeded",
      originExecutionId: thirdExecutionId,
      matchingOutcomeCount: 3,
      interventionCount: 1,
    });
    expect(intervention.head.state.capabilityExecutions).toHaveLength(
      previousExecutionCount,
    );
    expect(activeCall(intervention.head).activationCount).toBe(
      call.activationCount + 1,
    );
    expect(intervention.head.state.operationSupervision.interventions).toEqual([
      {
        capabilityId: "files.read",
        actionFingerprint: FINGERPRINT_A,
        priorOutcome: "succeeded",
        outcomeFingerprint: "succeeded",
        originExecutionId: thirdExecutionId,
        matchingOutcomeCount: 3,
        interventionCount: 1,
        interventionCallId: call.callId,
        interventionInvocationAttempt: call.activationCount,
      },
    ]);

    const beforeRejectedAttempt = ledger.current();
    const active = activeCall(beforeRejectedAttempt);
    expect(
      await ledger.apply({
        expectedHead: beforeRejectedAttempt,
        command: {
          authority: "active_role",
          type: "begin_capability_execution",
          callId: active.callId,
          invocationAttempt: active.activationCount,
          ...observationAttempt(FINGERPRINT_A),
        },
      }),
    ).toMatchObject({
      ok: false,
      status: "rejected",
      code: "operation_supervision_limit_exceeded",
      head: beforeRejectedAttempt,
    });
    expect(ledger.current()).toBe(beforeRejectedAttempt);
  });

  test("supervises repeated failures with the same non-failing intervention", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });

    await executeSingle(ledger, mutationAttempt(FINGERPRINT_A), "failed");
    await executeSingle(ledger, mutationAttempt(FINGERPRINT_A), "failed");
    const thirdExecutionId = await executeSingle(
      ledger,
      mutationAttempt(FINGERPRINT_A),
      "failed",
    );

    const before = ledger.current();
    const call = activeCall(before);
    const result = await ledger.transactions!.beginCapabilityExecution({
      expectedHead: before,
      callId: call.callId,
      invocationAttempt: call.activationCount,
      ...mutationAttempt(FINGERPRINT_A),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.issueCode);
    expect(result.commit.effect).toMatchObject({
      type: "operation_supervision_intervened",
      priorOutcome: "failed",
      outcomeFingerprint: FAILURE_FINGERPRINT_A,
      originExecutionId: thirdExecutionId,
      actionFingerprint: FINGERPRINT_A,
    });
    expect(activeCall(result.commit.head).status).toBe("active");
  });

  test("a different decision retires the intervention and stale intervention evidence is rejected", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
    for (let i = 0; i < 3; i++) await executeSingle(ledger, observationAttempt(FINGERPRINT_A));

    const warned = ledger.current();
    const call = activeCall(warned);
    const intervention = await ledger.transactions!.beginCapabilityExecution({
      expectedHead: warned,
      callId: call.callId,
      invocationAttempt: call.activationCount,
      ...observationAttempt(FINGERPRINT_A),
    });
    expect(intervention.ok).toBe(true);
    if (!intervention.ok) throw new Error(intervention.issueCode);
    expect(intervention.commit.effect.type).toBe("operation_supervision_intervened");
    const previous = intervention.commit.head.state.operationSupervision;
    await executeSingle(ledger, mutationAttempt(FINGERPRINT_B));
    const current = ledger.current();
    expect(current.state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", actionFingerprint: FINGERPRINT_B, matchingOutcomeCount: 1 },
    ]);
    expect(current.state.operationSupervision.interventions).toEqual([]);
    expect(validateRoleCallCandidate(current)).toEqual([]);
    expect(validateRoleCallCandidate({
      state: { ...current.state, operationSupervision: previous },
      policy: current.policy,
    })).toContainEqual({
      code: "invalid_role_operation_supervision",
      path: "state.operationSupervision",
    });

    await executeSingle(ledger, mutationAttempt(FINGERPRINT_B));
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", actionFingerprint: FINGERPRINT_B, matchingOutcomeCount: 2 },
    ]);
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", actionFingerprint: FINGERPRINT_A, matchingOutcomeCount: 1 },
    ]);
  });

  test.each(["succeeded", "failed"] as const)("an unrelated %s decision breaks the previous warning", async outcome => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
    for (let i = 0; i < 3; i++) await executeSingle(ledger, observationAttempt(FINGERPRINT_A));

    await executeSingle(ledger, mutationAttempt(FINGERPRINT_B), outcome);
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", capabilityId: "files.write", actionFingerprint: FINGERPRINT_B,
        priorOutcome: outcome, matchingOutcomeCount: 1 },
    ]);
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", actionFingerprint: FINGERPRINT_A, matchingOutcomeCount: 1 },
    ]);
  });

  test("an untracked mixed operation breaks the sequence without acquiring its own identity", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    await executeSingle(ledger, mixedAttempt());
    expect(ledger.current().state.operationSupervision.entries).toEqual([]);
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", matchingOutcomeCount: 1 },
    ]);
  });

  test("a changed outcome or missing fingerprint breaks an otherwise identical sequence", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
    const attempt = observationAttempt(FINGERPRINT_A);
    await executeSingle(ledger, attempt, "failed");
    await executeSingle(ledger, attempt);
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", priorOutcome: "succeeded", matchingOutcomeCount: 1 },
    ]);
    await executeSingle(ledger, observationAttempt());
    expect(ledger.current().state.operationSupervision.entries).toEqual([]);
    await executeSingle(ledger, attempt);
    await executeSingle(ledger, attempt, "succeeded", null);
    expect(ledger.current().state.operationSupervision.entries).toEqual([]);
    await executeSingle(ledger, attempt);
    await executeSingle(ledger, attempt);
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "tracking", priorOutcome: "succeeded", matchingOutcomeCount: 2 },
    ]);
    await executeSingle(ledger, attempt);
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      { stage: "warning", priorOutcome: "succeeded", matchingOutcomeCount: 3 },
    ]);
  });

  test("does not treat distinct failure fingerprints as the same failure", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });

    await executeSingle(
      ledger,
      observationAttempt(FINGERPRINT_A),
      "failed",
      FAILURE_FINGERPRINT_A,
    );
    await executeSingle(
      ledger,
      observationAttempt(FINGERPRINT_A),
      "failed",
      FAILURE_FINGERPRINT_B,
    );

    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      {
        stage: "tracking",
        actionFingerprint: FINGERPRINT_A,
        priorOutcome: "failed",
        outcomeFingerprint: FAILURE_FINGERPRINT_B,
        matchingOutcomeCount: 1,
      },
    ]);
  });

  test("applies one atomic supervision decision to a unique batch", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });

    await executeBatch(ledger);
    await executeBatch(ledger);
    await executeBatch(ledger);
    expect(ledger.current().state.operationSupervision.entries).toMatchObject([
      {
        stage: "warning",
        actionFingerprint: FINGERPRINT_A,
        priorOutcome: "succeeded",
      },
      {
        stage: "warning",
        actionFingerprint: FINGERPRINT_B,
        priorOutcome: "failed",
      },
    ]);

    const before = ledger.current();
    const call = activeCall(before);
    const result = await ledger.transactions!.beginCapabilityBatch({
      expectedHead: before,
      callId: call.callId,
      invocationAttempt: call.activationCount,
      entries: observationBatchEntries(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.issueCode);
    expect(result.commit.effect).toMatchObject({
      type: "operation_supervision_intervened",
      actionFingerprint: FINGERPRINT_A,
      priorOutcome: "succeeded",
      outcomeFingerprint: "succeeded",
    });
    expect(result.commit.head.state.capabilityExecutions).toHaveLength(
      before.state.capabilityExecutions.length,
    );
    expect(
      result.commit.head.state.operationSupervision.entries[1],
    ).toMatchObject({
      stage: "warning",
      actionFingerprint: FINGERPRINT_B,
    });
  });

  test("rejects structurally perfect intervention evidence forged over a child activation", async () => {
    const ledger = createRootCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));

    const warned = ledger.current();
    const root = activeCall(warned);
    const forgedInvocationAttempt = root.activationCount;
    await openWorker(ledger, "Perform an unrelated bounded child task.");
    await returnActiveWorker(ledger);

    const resumed = ledger.current();
    const warning = resumed.state.operationSupervision.entries[0];
    if (warning?.stage !== "warning") {
      throw new Error("operation supervision warning missing");
    }
    const forgedDecision = assessRoleOperationSupervisionAttempt({
      state: resumed.state.operationSupervision,
      callId: root.callId,
      invocationAttempt: forgedInvocationAttempt,
      capabilityId: warning.capabilityId,
      actionFingerprint: warning.actionFingerprint,
    });
    if (forgedDecision.disposition !== "intervene") {
      throw new Error("forged operation supervision decision missing");
    }
    const forgedState = {
      ...resumed.state,
      operationSupervision: forgedDecision.state,
    };

    expect(
      resumed.state.capabilityExecutions.some(
        (execution) =>
          execution.callId === root.callId &&
          execution.invocationAttempt === forgedInvocationAttempt,
      ),
    ).toBe(false);
    expect(
      validateRoleCallCandidate({
        state: forgedState,
        policy: resumed.policy,
      }),
    ).toContainEqual({
      code: "invalid_role_operation_supervision",
      path: "state.operationSupervision",
    });
  });

  test("preserves supervision across role-call boundaries and rejects forged intervention evidence", async () => {
    const ledger = createDelegatedCapabilityLedger();
    await applyCommitted(ledger, { authority: "runtime", type: "create_root" });
    await openWorker(ledger, "Observe the first bounded target.");
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    await executeSingle(ledger, observationAttempt(FINGERPRINT_A));
    await returnActiveWorker(ledger);
    await openWorker(ledger, "Continue the bounded observation.");

    const before = ledger.current();
    const worker = activeCall(before);
    const result = await ledger.transactions!.beginCapabilityExecution({
      expectedHead: before,
      callId: worker.callId,
      invocationAttempt: worker.activationCount,
      ...observationAttempt(FINGERPRINT_A),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error(result.issueCode);
    expect(result.commit.effect.type).toBe("operation_supervision_intervened");

    const valid = result.commit.head.state;
    const intervention = valid.operationSupervision.interventions[0]!;
    expect(
      validateRoleCallCandidate({
        state: valid,
        policy: result.commit.head.policy,
      }),
    ).toEqual([]);
    expect(
      validateRoleCallCandidate({
        state: { ...valid, requestId: `${valid.requestId}-other` },
        policy: result.commit.head.policy,
      }),
    ).toContainEqual({
      code: "invalid_role_operation_supervision",
      path: "state.operationSupervision",
    });
    const executedAttempt = valid.capabilityExecutions[0]!;
    const forgedIntervention = {
      ...intervention,
      interventionCallId: executedAttempt.callId,
      interventionInvocationAttempt: executedAttempt.invocationAttempt,
    };
    const invalidSupervisionStates = [
      {
        operationSupervision: {
          ...valid.operationSupervision,
          interventions: [],
        },
        expectedIssue: {
          code: "invalid_role_operation_supervision",
          path: "state.operationSupervision",
        },
      },
      {
        operationSupervision: {
          ...valid.operationSupervision,
          interventions: [
            { ...intervention, originExecutionId: "execution-forged" },
          ],
        },
        expectedIssue: {
          code: "invalid_role_operation_supervision",
          path: "state.operationSupervision",
        },
      },
      {
        operationSupervision: {
          ...valid.operationSupervision,
          entries: valid.operationSupervision.entries.map((entry) =>
            entry.stage === "intervened"
              ? { stage: "intervened" as const, ...forgedIntervention }
              : entry,
          ),
          interventions: [forgedIntervention],
        },
        expectedIssue: {
          code: "invalid_role_operation_supervision",
          path: "state.operationSupervision",
        },
      },
      {
        operationSupervision: {
          ...valid.operationSupervision,
          interventions: [intervention, { ...intervention }],
        },
        expectedIssue: {
          code: "invalid_role_call_state_shape",
          path: "state",
        },
      },
      {
        operationSupervision: {
          ...valid.operationSupervision,
          entries: valid.operationSupervision.entries.map((entry) => ({
            ...entry,
            originExecutionId: "execution-forged",
          })),
        },
        expectedIssue: {
          code: "invalid_role_operation_supervision",
          path: "state.operationSupervision",
        },
      },
    ];
    for (const {
      operationSupervision,
      expectedIssue,
    } of invalidSupervisionStates) {
      expect(
        validateRoleCallCandidate({
          state: { ...valid, operationSupervision },
          policy: result.commit.head.policy,
        }),
      ).toContainEqual(expectedIssue);
    }
  });
});
