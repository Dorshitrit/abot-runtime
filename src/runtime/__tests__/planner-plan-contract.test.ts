import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { ROLE_CALL_OBJECTIVE_MAX_LENGTH, ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH } from "../orchestration/role-calls/index.js";
import { createSupervisorDecisionFormat } from "../steps/supervisor-decision/format.js";
import { parseSupervisorDecisionOutput } from "../steps/supervisor-decision/parser.js";

const options = {
  allowedRoleIds: ["worker"], remainingRoleCalls: 2,
  availableWorkerCapabilityCatalog: [{ groupId: "documents", memberCount: 1, effects: ["observation"] }],
} as const;
const format = createSupervisorDecisionFormat(options);
const workerCapabilityScope = { catalogGroupIds: ["documents"] };
const first = { title: "Inspect target", objective: "Inspect the current target state.", workerCapabilityScope };
const last = { title: "Check status", objective: "Verify the reported status.", workerCapabilityScope };
const plan = { summary: "Inspect and verify the target.", items: [first, last] };
const proposal = { action: "create_plan", plan };

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

test("the Supervisor trims the ordered plan and binds only its first Worker", () => {
  const padded = { ...first, title: "  Inspect target  ", objective: "  Inspect the current target state.  " };
  const decision = { ...proposal, plan: { summary: "  Inspect and verify the target.  ", items: [padded, last] } };
  expect(validateJsonSchemaValue(format, { decision })).toBeUndefined();
  const parsed = parseSupervisorDecisionOutput(JSON.stringify({ decision }), options);
  expect(parsed).toEqual({
    ok: true,
    decision: {
      action: "invoke_role", roleId: "worker", objective: first.objective, workerCapabilityScope,
      plannerPlan: { mode: "declare", plan, selectedItemIndexes: [0] },
    },
  });
  if (!parsed.ok || parsed.decision.action !== "invoke_role" || parsed.decision.roleId !== "worker")
    throw new Error("expected_worker_plan");
  expect(Object.isFrozen(parsed.decision)).toBe(true);
  expect(Object.isFrozen(parsed.decision.plannerPlan)).toBe(true);
});

test("plan bounds apply to every item and only Runtime chooses the first assignment", () => {
  const objective = "x".repeat(ROLE_CALL_OBJECTIVE_MAX_LENGTH);
  const title = "t".repeat(ROLE_CALL_PLAN_ITEM_TITLE_MAX_LENGTH);
  const bounded = { ...proposal, plan: { summary: objective, items: [first, { ...last, title, objective }] } };
  expect(validateJsonSchemaValue(format, { decision: bounded })).toBeUndefined();
  expect(parseSupervisorDecisionOutput(JSON.stringify({ decision: bounded }), options).ok).toBe(true);
  for (const decision of [
    { ...proposal, plan: { ...plan, summary: objective + "x" } },
    { ...proposal, plan: { ...plan, items: [first, { ...last, title: title + "t" }] } },
    { ...proposal, plan: { ...plan, items: [first, { ...last, objective: objective + "x" }] } },
    { ...proposal, selectedItemIndexes: [0] },
    { ...proposal, selectedItemIndexes: [1] },
    { ...proposal, selectedItemIndexes: [0, 1] },
    { ...proposal, planItemIds: ["plan-call-1-item-2"] },
    { ...proposal, plan: { ...plan, items: [first, { ...last, workingDirectory: "." }] } },
  ]) {
    expect(validateJsonSchemaValue(format, { decision })).toBeDefined();
    expect(parseSupervisorDecisionOutput(JSON.stringify({ decision }), options))
      .toMatchObject({ ok: false, stage: "domain_parser" });
  }
});

test("accepted plan diagnostics report the action and item count without plan text", () => {
  configureDebugLogger({ enabled: true });
  const output = vi.spyOn(console, "log").mockImplementation(() => {});
  const secret = "PLAN_CONTENT_MUST_NOT_REACH_DIAGNOSTICS";
  const decision = { ...proposal, plan: { summary: secret, items: [{ title: secret, objective: secret, workerCapabilityScope }] } };
  expect(parseSupervisorDecisionOutput(JSON.stringify({ decision }), {
    ...options, diagnostic: { requestId: "supervisor-plan", modelStep: "supervisor.decision" },
  }).ok).toBe(true);
  const logs = output.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(logs).toContainEqual(expect.objectContaining({
    scope: "runtime.supervisor", event: "decision.accepted", selectedAction: "create_plan", planItemCount: 1,
  }));
  expect(JSON.stringify(logs)).not.toContain(secret);
  expect(JSON.stringify(logs)).not.toContain("workingDirectory");
});
