import { legacyPlannerApproval } from "./support/legacy-planner-approval.js";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  configureDebugLogger,
  resetDebugLoggerConfig,
} from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { actionFingerprint } from "./support/request-approval-runner-fixture.js";
import {
  createSupervisorPlanApprovalFixture,
  workerObjective,
} from "./support/planner-return-approval-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => {
  resetDebugLoggerConfig();
  vi.restoreAllMocks();
});

test.each([true, false])(
  "rejects an archived SUPER Planner return path before restoring the action with approval=%s",
  async (approved) => {
    const fixture = createSupervisorPlanApprovalFixture(approved);
    const continuation = structuredClone(legacyPlannerApproval);
    const decision = { approvalId: "approval-exact", actionFingerprint, decision: { approved } };
    await expect(runRequestRunner(fixture.makeRequest(), {
      durableApproval: true, continuation, decisions: [decision],
    })).rejects.toThrow("super_planner_approval_incompatible");
    expect(continuation).toEqual(legacyPlannerApproval);
    expect(fixture.prepare).not.toHaveBeenCalled();
    expect(fixture.restore).not.toHaveBeenCalled();
    expect(fixture.appliedDecisions).not.toHaveBeenCalled();
    expect(fixture.executed).not.toHaveBeenCalled();
    expect(fixture.performed).not.toHaveBeenCalled();
    expect(fixture.invoke).not.toHaveBeenCalled();
    expect(fixture.invokeRaw).not.toHaveBeenCalled();
    expect(fixture.events("role.delegated")).toEqual([]);
    expect(fixture.events("role.returned")).toEqual([]);
    expect(fixture.onAcknowledgement).not.toHaveBeenCalled();
    expect(fixture.onAnswerToken).not.toHaveBeenCalled();
  },
);

test.each([true, false])(
  "resumes the parked Supervisor plan and dispatches the next Worker once with approval=%s",
  async (approved) => {
    const fixture = createSupervisorPlanApprovalFixture(approved);
    const waiting = await runRequestRunner(fixture.makeRequest(), { durableApproval: true });
    if (waiting.kind !== "awaiting_approval") throw new Error("expected saved approval wait");
    const continuation = JSON.parse(JSON.stringify(waiting.continuation));
    expect(continuation.ledger.state.calls).toMatchObject([
      { callId: "call-1", roleId: "supervisor", status: "waiting_for_child" },
      { callId: "call-2", roleId: "worker", parentCallId: "call-1", objective: workerObjective },
    ]);
    expect(continuation.ledger.state.plans).toMatchObject([{
      definition: { plannerCallId: "call-1", planId: "plan-call-1" },
      itemStates: [{ childCallId: "call-2", status: "in_progress" }, { childCallId: null, status: "pending" }],
    }]);
    expect(continuation.callers).toHaveLength(1);
    expect(continuation.preparedGroup.callId).toBe("call-2");
    expect(fixture.performed).not.toHaveBeenCalled();
    const decision = { approvalId: "approval-exact", actionFingerprint, decision: { approved } };
    const result = await runRequestRunner(fixture.makeRequest(), {
      durableApproval: true, continuation, decisions: [decision],
    });
    expect(result).toMatchObject({ kind: "completed", result: { output: "The delegated action settled." } });
    expect(fixture.prepare).toHaveBeenCalledOnce();
    expect(fixture.restore).toHaveBeenCalledOnce();
    expect(fixture.appliedDecisions).toHaveBeenCalledExactlyOnceWith(decision);
    expect(fixture.executed).toHaveBeenCalledExactlyOnceWith("capability-execution-1");
    expect(fixture.performed).toHaveBeenCalledTimes(approved ? 1 : 0);
    expect(fixture.events("role.delegated")).toMatchObject([
      { callerRole: "supervisor", childRole: "worker", childCallId: "call-2", objective: workerObjective },
      { callerRole: "supervisor", childRole: "worker", childCallId: "call-3", objective: "Interpret the prior observation." },
    ]);
    expect(fixture.events("role.returned")).toEqual([]);
    expect(fixture.invoke.mock.calls.map(([input]) => input.modelStep)).toEqual([
      "supervisor.decision", "supervisor.decision", "worker.decision", "capability.controls",
      "worker.decision", "worker.decision", "supervisor.decision", "supervisor.response",
    ]);
    expect(fixture.onAcknowledgement).toHaveBeenCalledOnce();
    expect(fixture.onAnswerToken).toHaveBeenCalledExactlyOnceWith("The delegated action settled.");
  },
);
