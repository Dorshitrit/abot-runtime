import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import {
  createRoleCallLedger,
  validateRoleCallPlans,
  SUPERVISOR_WORKER_V1_AUTHORITY_SNAPSHOT,
  type RoleCallLedger,
  type RoleCallPolicyInput,
} from "../orchestration/role-calls/index.js";
import {
  captureRoleCallLedgerCheckpoint,
  restoreRoleCallLedgerCheckpoint,
} from "../orchestration/role-calls/checkpoint.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const requestId = "ordered-supervisor-work";
const policy: RoleCallPolicyInput = {
  limits: {
    maxDepth: 4, maxCalls: 10, maxCapabilityExecutions: 16,
    maxObjectiveChars: 8192, maxResultChars: 8192, maxResponseChars: 65536,
  },
};
const read = { catalogGroupIds: ["read"] };
const write = { catalogGroupIds: ["write"] };
const first = { title: "Inspect", objective: "Inspect the target.", workerCapabilityScope: read };
const second = { title: "Update", objective: "Update the target.", workerCapabilityScope: write };
const third = { title: "Confirm", objective: "Confirm the update.", workerCapabilityScope: read };
const plan = { summary: "Update the target.", items: [first, second, third] };
const direct = {
  type: "open_child", authority: "active_role", callerCallId: "call-1",
  roleId: "worker", objective: "Resolve context.", workerSteeringVersion: 0,
};
const declaration = {
  ...direct, objective: first.objective, workerCapabilityScope: read,
  plannerPlan: { mode: "declare", plan, selectedItemIndexes: [0] },
};
const extension = {
  ...direct, objective: second.objective, workerCapabilityScope: write,
  plannerPlan: { mode: "extend", extension: { items: [second] }, selectedItemIndexes: [0] },
};
const response = {
  type: "complete_root_response", authority: "supervisor",
  callId: "call-1", response: "The confirmed result is ready.",
};

function select(number: 2 | 3) {
  const { objective, workerCapabilityScope } = plan.items[number - 1]!;
  return {
    ...direct, objective, workerCapabilityScope,
    plannerPlan: { mode: "select", itemIds: [`plan-call-1-item-${number}`] },
  };
}

async function rootedLedger(options = policy) {
  const ledger = createRoleCallLedger({ requestId, policy: options });
  await commit(ledger, { authority: "runtime", type: "create_root" });
  return ledger;
}

async function commit(ledger: RoleCallLedger, command: unknown) {
  const result = await ledger.apply({ expectedHead: ledger.current(), command });
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.effect;
}

async function reject(ledger: RoleCallLedger, command: unknown, code = "planner_plan_binding_invalid") {
  const head = ledger.current();
  expect(await ledger.apply({ expectedHead: head, command })).toMatchObject({ ok: false, code });
  expect(ledger.current()).toBe(head);
}

function settle(ledger: RoleCallLedger, outcome: "completed" | "failed" | "yielded" = "completed") {
  return commit(ledger, {
    type: "return_child", authority: "runtime", callerCallId: "call-1",
    childCallId: ledger.current().state.activeCallId, outcome, summary: "Returned.",
    ...(outcome === "yielded" ? { steeringVersion: 1 } : {}),
  });
}

test("direct children can surround an ordered batch, including a later extension", async () => {
  const ledger = await rootedLedger();
  await commit(ledger, direct);
  await settle(ledger);
  const started = await commit(ledger, { ...declaration, dependencyResultRefs: ["result-1"] });
  expect(started).toMatchObject({ childCallId: "call-3", planItemIds: ["plan-call-1-item-1"] });
  await settle(ledger, "failed");
  await commit(ledger, { ...select(2), dependencyResultRefs: ["result-1", "result-2"] });
  await settle(ledger);
  await commit(ledger, select(3));
  await settle(ledger);
  await commit(ledger, direct);
  expect(await settle(ledger, "yielded")).not.toHaveProperty("planItemIds");
  await reject(ledger, {
    ...extension, workerSteeringVersion: 1,
    plannerPlan: { ...extension.plannerPlan, extension: { items: [second], summary: "  " } },
  });
  await commit(ledger, { ...extension, workerSteeringVersion: 1 });
  expect(await settle(ledger)).toMatchObject({ planItemIds: ["plan-call-1-item-4"] });
  await commit(ledger, direct);
  expect(await settle(ledger)).not.toHaveProperty("planItemIds");
  await commit(ledger, response);
  const current = ledger.current().state.plans[0]!;
  expect(current.definition).toMatchObject({ version: 2, plannerCallId: "call-1" });
  expect(current.itemStates.map((entry) => entry.status)).toEqual(["blocked", "done", "done", "done"]);
});

test("a direct child between same-steering batches requires a distinct plan version", async () => {
  const ledger = await rootedLedger();
  await commit(ledger, declaration);
  await settle(ledger);
  await commit(ledger, select(2));
  await settle(ledger);
  await commit(ledger, select(3));
  await settle(ledger);
  await commit(ledger, extension);
  await settle(ledger);

  const contiguous = ledger.current();
  expect(contiguous.state.plans[0]!.definition.version).toBe(2);
  expect(validateRoleCallPlans(contiguous.state, contiguous.policy)).toEqual([]);

  await commit(ledger, direct);
  await settle(ledger);
  await commit(ledger, extension);
  const { state, policy } = ledger.current();
  expect(state.plans[0]!.definition.version).toBe(3);
  expect(validateRoleCallPlans(state, policy)).toEqual([]);

  const collapsed = structuredClone(state);
  Object.assign(collapsed.plans[0]!.definition, { version: 1 });
  expect(validateRoleCallPlans(collapsed, policy)).toEqual([
    { code: "invalid_role_call_plan_progress", path: "state.plans.0" },
  ]);
});

test("an earlier steering return cannot retire pending items after a completed Worker", async () => {
  const ledger = await rootedLedger();
  await commit(ledger, direct);
  await settle(ledger, "yielded");
  await commit(ledger, { ...declaration, workerSteeringVersion: 1 });
  await settle(ledger);

  const { state, policy } = ledger.current();
  const unrelated = structuredClone(state);
  for (const item of unrelated.plans[0]!.itemStates.slice(1)) {
    Object.assign(item, { status: "retired", retiredBySteeringVersion: 1 });
  }
  expect(validateRoleCallPlans(unrelated, policy)).toEqual([
    { code: "invalid_role_call_plan_progress", path: "state.plans.0" },
  ]);
});

test("only the exact frozen Supervisor contract can submit ordered scoped Worker items", async () => {
  const other = await rootedLedger({
    ...policy, authority: { ...SUPERVISOR_WORKER_V1_AUTHORITY_SNAPSHOT, rootContractId: "other" },
  });
  await reject(other, declaration);
  const ledger = await rootedLedger();
  await reject(ledger, { ...declaration, workerCapabilityScope: write });
  await reject(ledger, { ...declaration, objective: second.objective });
  await reject(ledger, { ...declaration, workerCapabilityScope: undefined, roleId: "planner", workerSteeringVersion: undefined });
  await reject(ledger, {
    ...declaration,
    plannerPlan: { ...declaration.plannerPlan, selectedItemIndexes: [0, 1] },
  });
  await reject(ledger, {
    ...declaration, objective: second.objective, workerCapabilityScope: write,
    plannerPlan: { ...declaration.plannerPlan, selectedItemIndexes: [1] },
  });
  await reject(ledger, {
    ...declaration, plannerPlan: {
      ...declaration.plannerPlan,
      plan: { ...plan, items: [first, { title: second.title, objective: second.objective }] },
    },
  });
  await commit(ledger, {
    ...direct, plannerPlan: {
      ...declaration.plannerPlan,
      plan: { ...plan, items: [{ title: "Inspect", objective: direct.objective, workerCapabilityScope: null }] },
    },
  });
  await settle(ledger, "failed");
  await commit(ledger, response);
});

test("a pending item cannot be skipped, switched, extended or superseded by a normal response", async () => {
  const ledger = await rootedLedger();
  await commit(ledger, declaration);
  await settle(ledger);
  await reject(ledger, direct);
  await reject(ledger, extension);
  await reject(ledger, select(3));
  await reject(ledger, { ...select(2), workerSteeringVersion: 1 });
  await reject(ledger, { ...select(2), workerCapabilityScope: read });
  await reject(ledger, { ...select(2), objective: first.objective }, "planner_plan_item_unavailable");
  await reject(ledger, response, "planner_plan_incomplete");
  await commit(ledger, select(2));
  await settle(ledger, "yielded");
  expect(ledger.current().state.plans[0]?.itemStates.map((entry) => entry.status))
    .toEqual(["done", "retired", "retired"]);
  await reject(ledger, select(3));
  await reject(ledger, extension);
  await commit(ledger, { ...extension, workerSteeringVersion: 1 });
  await settle(ledger);
  await commit(ledger, response);
});

test("approval restore preserves the bound item, rejects mismatched scope and reordered progress", async () => {
  const ledger = await rootedLedger();
  await commit(ledger, declaration);
  await settle(ledger);
  await commit(ledger, select(2));
  const parked = await ledger.transactions!.beginCapabilityExecution({
    expectedHead: ledger.current(), callId: "call-3", invocationAttempt: 1,
    capabilityId: "example.update", declaredEffect: "mutation",
    intent: second.objective, controlsJson: "{}",
  });
  expect(parked.ok).toBe(true);
  const checkpoint = captureRoleCallLedgerCheckpoint(ledger);
  const restored = restoreRoleCallLedgerCheckpoint(JSON.parse(JSON.stringify(checkpoint)), { requestId, policy });
  expect(restored.current().state).toEqual(ledger.current().state);
  const mismatched = structuredClone(checkpoint);
  Object.assign(mismatched.state.calls[2]!, { workerCapabilityScope: read });
  expect(() => restoreRoleCallLedgerCheckpoint(mismatched, { requestId, policy }))
    .toThrow("role_call_checkpoint_state_invalid");
  const changedBinding = structuredClone(checkpoint);
  Object.assign(changedBinding.state.calls[2]!, { workerSteeringVersion: 1 });
  expect(() => restoreRoleCallLedgerCheckpoint(changedBinding, { requestId, policy }))
    .toThrow("role_call_checkpoint_state_invalid");
  const reordered = structuredClone(checkpoint);
  const items = reordered.state.plans[0]!.itemStates;
  Object.assign(items[0]!, { childCallId: null, status: "pending" });
  Object.assign(items[2]!, { childCallId: "call-2", status: "done" });
  Object.assign(reordered.state.plans[0]!.definition.items[2]!, { objective: first.objective });
  expect(() => restoreRoleCallLedgerCheckpoint(reordered, { requestId, policy }))
    .toThrow("role_call_checkpoint_state_invalid");
});
