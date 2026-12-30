import { expect, test } from "vitest";
import type { RoleCallLedgerHead, RoleCallWorkerCapabilityScope } from "../orchestration/role-calls/index.js";
import { requireRootCallFrame } from "../request/root-capability-binding.js";
import { nextRootPlanWorker } from "../request/root-plan-dispatch.js";
import { projectSupervisorCallIdentity, projectSupervisorResumeContext } from "../steps/supervisor-decision/ledger-projection.js";
import { applySteeringFixtureCommand, createSuperWorkerSteeringFixture } from "./support/super-worker-steering-fixture.js";

function rootActivation(head: RoleCallLedgerHead) {
  const callIdentity = projectSupervisorCallIdentity(head);
  const call = requireRootCallFrame({ head, callId: callIdentity.callId });
  return { head, call, callIdentity };
}

const writeScope = { catalogGroupIds: ["write"] };
const mismatch = new Error("root_plan_worker_return_mismatch");

async function returnFirstWorker(
  outcome: "completed" | "failed" | "yielded" = "completed",
  nextScope: RoleCallWorkerCapabilityScope | null = writeScope,
  workerSteeringVersion = 0,
) {
  const { ledger, callerCall } = await createSuperWorkerSteeringFixture();
  const first = { title: "Inspect", objective: "Inspect the source.", workerCapabilityScope: null };
  const next = { title: "Save", objective: "Save the report.", workerCapabilityScope: nextScope };
  const opened = await applySteeringFixtureCommand(ledger, {
    authority: "active_role", type: "open_child", callerCallId: callerCall.callId, roleId: "worker",
    objective: first.objective, workerSteeringVersion,
    plannerPlan: { mode: "declare", plan: { summary: "Prepare the report.", items: [first, next] }, selectedItemIndexes: [0] },
  });
  const returned = await applySteeringFixtureCommand(ledger, {
    authority: "runtime", type: "return_child", callerCallId: callerCall.callId,
    childCallId: opened.head.state.activeCallId!, outcome, summary: "Returned.",
    ...(outcome === "yielded" ? { steeringVersion: 1 } : {}),
  });
  const activation = rootActivation(ledger.current());
  const resume = projectSupervisorResumeContext(ledger, returned);
  return { ledger, activation, resume, next };
}

test.each(["completed", "failed"] as const)("a %s Worker advances only the next bound item", async outcome => {
  const { ledger, activation, resume, next } = await returnFirstWorker(outcome);
  const dispatch = nextRootPlanWorker(activation, resume);
  expect(dispatch?.decisionSteeringVersion).toBe(0);
  expect(dispatch?.decision).toEqual({
    action: "invoke_role", roleId: "worker", objective: next.objective, workerCapabilityScope: writeScope,
    plannerPlan: { mode: "select", itemIds: ["plan-call-1-item-2"] },
  });
  expect(ledger.current()).toBe(activation.head);
});

test("the Supervisor decides when there is no plan or steering has retired the remaining items", async () => {
  const { ledger } = await createSuperWorkerSteeringFixture();
  expect(nextRootPlanWorker(rootActivation(ledger.current()), undefined)).toBeUndefined();
  const { activation, resume } = await returnFirstWorker("yielded");
  expect(nextRootPlanWorker(activation, resume)).toBeUndefined();
});

test("an explicit null scope dispatches without a scope, while a missing scope is rejected", async () => {
  const { activation, resume } = await returnFirstWorker("completed", null, 2);
  const dispatch = nextRootPlanWorker(activation, resume);
  expect(dispatch?.decisionSteeringVersion).toBe(2);
  expect(dispatch?.decision.action).toBe("invoke_role");
  expect(dispatch!.decision).not.toHaveProperty("workerCapabilityScope");
  const state = structuredClone(activation.head.state);
  Reflect.deleteProperty(state.plans[0]!.definition.items[1]!, "workerCapabilityScope");
  const invalid = { ...activation, head: { ...activation.head, state } };
  expect(() => nextRootPlanWorker(invalid, resume)).toThrow(mismatch);
});

test.each(["in_progress", "retired"])("a matching return cannot advance past an item marked %s", async status => {
  const { activation, resume } = await returnFirstWorker();
  const state = structuredClone(activation.head.state);
  Object.assign(state.plans[0]!.itemStates[0]!, { status });
  const invalid = { ...activation, head: { ...activation.head, state } };
  expect(() => nextRootPlanWorker(invalid, resume)).toThrow(mismatch);
});

test("a missing or mismatched return cannot advance the plan or change the ledger", async () => {
  const { ledger, activation, resume } = await returnFirstWorker();
  for (const invalid of [
    undefined,
    { ...resume, callerCallId: "other" },
    { ...resume, invocationAttempt: resume.invocationAttempt - 1 },
    { ...resume, returnedChildCallId: "other" },
    { ...resume, returnedResultRef: "other" },
  ]) {
    expect(() => nextRootPlanWorker(activation, invalid)).toThrow(mismatch);
    expect(ledger.current()).toBe(activation.head);
  }
});

test("the previous Worker must belong to the root, be its last child and carry a steering version", async () => {
  const { activation, resume } = await returnFirstWorker();
  for (const patch of [{ roleId: "planner" }, { parentCallId: "other" }, { workerSteeringVersion: undefined }]) {
    const state = structuredClone(activation.head.state);
    Object.assign(state.calls.find(call => call.callId === resume.returnedChildCallId)!, patch);
    const invalid = { ...activation, head: { ...activation.head, state } };
    expect(() => nextRootPlanWorker(invalid, resume)).toThrow(mismatch);
  }
  const call = { ...activation.call, childCallIds: [...activation.call.childCallIds, "later"] };
  expect(() => nextRootPlanWorker({ ...activation, call }, resume)).toThrow(mismatch);
});
