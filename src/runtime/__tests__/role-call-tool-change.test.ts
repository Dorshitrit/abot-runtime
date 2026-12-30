import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  createRoleCallLedger,
  latestRolePlanSteeringVersion,
  type RoleCallLedger,
  type RoleCallPolicyInput,
} from "../orchestration/role-calls/index.js";
import {
  captureRoleCallLedgerCheckpoint,
  restoreRoleCallLedgerCheckpoint,
} from "../orchestration/role-calls/checkpoint.js";
import { validateRoleCallPlans } from "../orchestration/role-calls/plan-validation.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const policy: RoleCallPolicyInput = {
  limits: {
    maxDepth: 4, maxCalls: 12, maxCapabilityExecutions: 16,
    maxObjectiveChars: 8192, maxResultChars: 8192, maxResponseChars: 65536,
  },
};
const requestId = "worker-tool-change";
const items = ["Inspect", "Update", "Verify", "Deliver"].map(title => ({
  title, objective: `${title} the target.`, workerCapabilityScope: { catalogGroupIds: ["read"] },
}));
const worker = {
  type: "open_child", authority: "active_role", callerCallId: "call-1",
  roleId: "worker", workerSteeringVersion: 0,
};
const requestedChange = {
  type: "return_child", authority: "runtime", callerCallId: "call-1",
  outcome: "failed", toolChangeRequested: true, summary: "The assignment requires a different capability.",
};

async function commit(ledger: RoleCallLedger, command: unknown) {
  const result = await ledger.apply({ expectedHead: ledger.current(), command });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.effect;
}

async function startPlan() {
  const ledger = createRoleCallLedger({ requestId, policy });
  await commit(ledger, { type: "create_root", authority: "runtime" });
  const { objective, workerCapabilityScope } = items[0]!;
  await commit(ledger, {
    ...worker, objective, workerCapabilityScope,
    plannerPlan: { mode: "declare", plan: { summary: "Update the target.", items }, selectedItemIndexes: [0] },
  });
  return ledger;
}

function select(index: number) {
  const { objective, workerCapabilityScope } = items[index]!;
  return {
    ...worker, objective, workerCapabilityScope,
    plannerPlan: { mode: "select", itemIds: [`plan-call-1-item-${index + 1}`] },
  };
}

function replacement(steeringVersion = 0) {
  const update = { ...items[1]!, workerCapabilityScope: { catalogGroupIds: ["write"] } };
  return {
    ...worker, workerSteeringVersion: steeringVersion,
    objective: update.objective, workerCapabilityScope: update.workerCapabilityScope,
    plannerPlan: { mode: "extend", extension: { items: [update, items[2]!] }, selectedItemIndexes: [0] },
  };
}

test("a scoped tool change stops only the queued suffix and allows a fresh batch at the same steering version", async () => {
  const ledger = await startPlan();
  await commit(ledger, {
    type: "return_child", authority: "runtime", callerCallId: "call-1",
    childCallId: "call-2", outcome: "completed", summary: "Inspected.",
  });
  await commit(ledger, select(1));
  const effect = await commit(ledger, { ...requestedChange, childCallId: "call-3" });
  expect(effect).toMatchObject({ planItemIds: ["plan-call-1-item-2"] });
  const head = ledger.current();
  expect(head.state.activeCallId).toBe("call-1");
  const plan = head.state.plans[0]!;
  expect(plan.itemStates).toEqual([
    { itemId: "plan-call-1-item-1", status: "done", childCallId: "call-2" },
    { itemId: "plan-call-1-item-2", status: "blocked", childCallId: "call-3" },
    { itemId: "plan-call-1-item-3", status: "retired", childCallId: null, retiredByToolChangeCallId: "call-3" },
    { itemId: "plan-call-1-item-4", status: "retired", childCallId: null, retiredByToolChangeCallId: "call-3" },
  ]);
  expect(latestRolePlanSteeringVersion(plan)).toBeUndefined();
  expect(await ledger.apply({ expectedHead: head, command: select(2) })).toMatchObject({ ok: false });
  expect(ledger.current()).toBe(head);
  await commit(ledger, replacement());
  const next = ledger.current().state.plans[0]!;
  expect(next.definition.version).toBe(2);
  expect(next.itemStates.slice(0, 4)).toEqual(plan.itemStates);
  expect(next.itemStates.slice(4).map(row => row.status)).toEqual(["in_progress", "pending"]);
  await commit(ledger, {
    type: "return_child", authority: "runtime", callerCallId: "call-1",
    childCallId: "call-4", outcome: "yielded", steeringVersion: 1, summary: "Instructions changed.",
  });
  const yielded = ledger.current().state.plans[0]!;
  expect(yielded.itemStates.slice(0, 4)).toEqual(plan.itemStates);
  expect(latestRolePlanSteeringVersion(yielded)).toBe(1);
  expect(await ledger.apply({ expectedHead: ledger.current(), command: replacement() })).toMatchObject({ ok: false });
  await commit(ledger, replacement(1));
});

test("restoring a later approval requires contiguous retirement by the exact requesting Worker", async () => {
  const ledger = await startPlan();
  await commit(ledger, { ...requestedChange, childCallId: "call-2" });
  const blocked = ledger.current();
  const plan = blocked.state.plans[0]!;
  const reopened = {
    ...plan,
    itemStates: plan.itemStates.map((item, index) => index === 0 ? item : {
      itemId: item.itemId, childCallId: null, status: "pending" as const,
    }),
  };
  expect(validateRoleCallPlans({ ...blocked.state, plans: [reopened] }, blocked.policy)).not.toEqual([]);
  await commit(ledger, replacement());
  await commit(ledger, { ...requestedChange, childCallId: "call-3" });
  await commit(ledger, replacement());
  const parked = await ledger.transactions!.beginCapabilityExecution({
    expectedHead: ledger.current(), callId: "call-4", invocationAttempt: 1, capabilityId: "example.write",
    declaredEffect: "mutation", intent: "Update.", controlsJson: "{}",
  });
  expect(parked.ok).toBe(true);
  const checkpoint = captureRoleCallLedgerCheckpoint(ledger);
  const restored = restoreRoleCallLedgerCheckpoint(JSON.parse(JSON.stringify(checkpoint)), { requestId, policy });
  expect(restored.current().state).toEqual(ledger.current().state);
  function tamper(mutate: (copy: typeof checkpoint) => void) {
    const copy = structuredClone(checkpoint);
    mutate(copy);
    expect(() => restoreRoleCallLedgerCheckpoint(copy, { requestId, policy })).toThrow("role_call_checkpoint_state_invalid");
  }
  tamper(copy => Reflect.deleteProperty(copy.state.results[0]!, "toolChangeRequested"));
  tamper(copy => Object.assign(copy.state.plans[0]!.itemStates[5]!, { retiredByToolChangeCallId: "call-2" }));
  tamper(copy => Object.assign(copy.state.plans[0]!.itemStates[2]!, { retiredBySteeringVersion: 1 }));
  tamper(copy => Object.assign(copy.state.plans[0]!.itemStates[0]!, { retiredByToolChangeCallId: "call-2" }));
  tamper(copy => Object.assign(copy.state.plans[0]!.definition, { version: 2 }));
});

test("an ordinary failure leaves subsequent work pending and cannot justify tool-change retirement", async () => {
  const ledger = await startPlan();
  await commit(ledger, {
    type: "return_child", authority: "runtime", callerCallId: "call-1", childCallId: "call-2",
    outcome: "failed", summary: requestedChange.summary,
  });
  const { state, policy } = ledger.current();
  const plan = state.plans[0]!;
  expect(plan.itemStates.map(item => item.status)).toEqual(["blocked", "pending", "pending", "pending"]);
  const forged = {
    ...plan,
    itemStates: plan.itemStates.map((item, index) => index === 0 ? item : {
      ...item, status: "retired" as const, retiredByToolChangeCallId: "call-2",
    }),
  };
  expect(validateRoleCallPlans({ ...state, plans: [forged] }, policy)).not.toEqual([]);
  await commit(ledger, select(1));
});
