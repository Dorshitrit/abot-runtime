import { afterEach, beforeEach, expect, test } from "vitest";
import { remainingRootWorkerCalls } from "../request/root-plan-dispatch.js";
import { EXECUTION_AGENT_V1_EXECUTION_POLICY } from "../request/role-executor-composition.js";
import { projectOllamaFormat } from "../../model-gateway/structured-output.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { collectDecisionMaxLengthConstraints } from "../model/decision-schema.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { projectRoleChildReturnContext } from "../orchestration/role-calls/child-return.js";
import { createSupervisorDecisionFormat } from "../steps/supervisor-decision/format.js";
import { parseSupervisorDecisionOutput } from "../steps/supervisor-decision/parser.js";
import { createSupervisorDelegationFormat, parseSupervisorDelegationOutput } from "../steps/supervisor-decision/delegation-contract.js";
import { createFusedSupervisorRoutingFormat, parseFusedSupervisorRouting } from "../steps/supervisor-decision/fused-contracts.js";
import { createSupervisorMemoryRoutingFormat, parseSupervisorMemoryRoutingOutput } from "../steps/supervisor-decision/memory-fusion.js";
import { createSupervisorResumeSkillRoutingFormat } from "../steps/supervisor-decision/resume-skill-routing.js";
import { buildSupervisorPlanGuidance } from "../steps/supervisor-decision/role-guidance.js";
import { buildSupervisorDecisionInput } from "../steps/supervisor-decision/input.js";
import { buildSupervisorDelegationInput } from "../steps/supervisor-decision/delegation-input.js";
import { activeCoreSkillCall, commitSkillFixture, createCoreSkillContextFixture } from "./support/core-skill-read-context-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const options = {
  allowedRoleIds: ["worker"],
  remainingRoleCalls: 2,
  availableWorkerCapabilityCatalog: [
    { groupId: "read", memberCount: 1, effects: ["observation"] },
    { groupId: "write", memberCount: 1, effects: ["mutation"] },
  ],
} as const;
const first = { title: "Inspect", objective: "Read the input.", workerCapabilityScope: { catalogGroupIds: ["read"] } };
const last = { title: "Save", objective: "Write the report.", workerCapabilityScope: { catalogGroupIds: ["write"] } };
const plan = { summary: "Produce the report.", items: [first, last] };
const proposal = { action: "create_plan", plan };
const envelope = (decision: unknown) => JSON.stringify({ decision });
const accepted = {
  action: "invoke_role", roleId: "worker", objective: first.objective,
  workerCapabilityScope: first.workerCapabilityScope,
  plannerPlan: { mode: "declare", plan, selectedItemIndexes: [0] },
};

test("the gate's routing, normal routing and resumed memory/Skill contracts bind the entire ordered plan", () => {
  const routing = { ...options, allowMemoryRecall: true, allowSkillAuthoring: true };
  const fused = { ...options, includeTitle: true, includeAcknowledgement: true };
  const resumed = createSupervisorResumeSkillRoutingFormat(createSupervisorDecisionFormat(routing), ["guide"]);
  const presentation = { acknowledgement: "Got it.", title: "Report" };
  const fusedFormat = createFusedSupervisorRoutingFormat(fused);
  for (const format of [
    createSupervisorDelegationFormat(options), fusedFormat, createSupervisorDecisionFormat(routing),
    resumed, createSupervisorMemoryRoutingFormat(resumed),
  ]) {
    const wire = JSON.stringify(format.schema);
    const decision = format === fusedFormat ? { ...proposal, ...presentation } : proposal;
    expect(validateJsonSchemaValue(format, { decision })).toBeUndefined();
    expect(validateJsonSchemaValue(format, { decision: { ...decision, selectedItemIndexes: [1] } })).toBeDefined();
    expect(wire).not.toMatch(/"planner"|"reviewer"|selectedItemIndexes|planItemIds/);
    expect(format.postValidatedSchemaConstraints).toEqual(expect.arrayContaining(collectDecisionMaxLengthConstraints(format.schema)));
    expect(projectOllamaFormat(format).diagnostics).toHaveLength(collectDecisionMaxLengthConstraints(format.schema).length);
  }
  expect(parseFusedSupervisorRouting(envelope({ ...proposal, ...presentation }), fused))
    .toEqual({ ok: true, decision: { ...accepted, ...presentation } });
  expect(parseSupervisorDelegationOutput(envelope(proposal), options)).toEqual({ ok: true, decision: accepted });
  const parse = (text: string) => parseSupervisorDecisionOutput(text, routing);
  expect(parseSupervisorMemoryRoutingOutput(envelope(proposal), parse)).toEqual({ ok: true, decision: { decision: accepted } });
  expect(parse(envelope({ ...proposal, memoryCandidates: [] })).ok).toBe(false);
  expect(parseFusedSupervisorRouting(envelope({ ...proposal, ...presentation, responseRecommendation: "Done." }), fused).ok).toBe(false);
  expect(parse(envelope({ action: "invoke_role", roleId: "planner", objective: first.objective })).ok).toBe(false);
  expect(parse(envelope({ action: "invoke_role", roleId: "worker",
    objective: first.objective, workerCapabilityScope: first.workerCapabilityScope }))).toEqual({
    ok: true, decision: { action: "invoke_role", roleId: "worker",
      objective: first.objective, workerCapabilityScope: first.workerCapabilityScope },
  });
});

test.each([
  { ...proposal, selectedItemIndexes: [1] },
  { ...proposal, roleId: "worker" },
  { ...proposal, workerCapabilityScope: first.workerCapabilityScope },
  { ...proposal, plan: { ...plan, items: [] } },
  { ...proposal, plan: { ...plan, items: [first, last, first] } },
  { ...proposal, plan: { ...plan, items: [first, { ...last, workerCapabilityScope: { catalogGroupIds: ["other"] } }] } },
  { ...proposal, plan: { ...plan, items: [first, { ...last, workerCapabilityScope: null }] } },
  { ...proposal, plan: { ...plan, items: [first, { ...last, objective: " " }] } },
])("rejects a malformed proposal before dispatch %j", decision => {
  for (const parse of [parseSupervisorDelegationOutput, parseSupervisorDecisionOutput]) {
    expect(parse(envelope(decision), options)).toMatchObject({ ok: false, stage: "domain_parser" });
  }
});

test("only the Supervisor root receives a plan budget from its policy", async () => {
  const f = await createCoreSkillContextFixture();
  const head = f.ledger.current();
  const root = activeCoreSkillCall(f.ledger);
  expect(remainingRootWorkerCalls(head, root)).toBeGreaterThan(0);
  const otherPolicy = { ...head.policy, authority: EXECUTION_AGENT_V1_EXECUTION_POLICY.authority };
  expect(remainingRootWorkerCalls({ ...head, policy: otherPolicy }, root)).toBe(0);
  const worker = await f.open("worker");
  expect(remainingRootWorkerCalls(f.ledger.current(), worker)).toBe(0);
});

test("planning needs a Worker and a positive known budget", async () => {
  const f = await createCoreSkillContextFixture();
  for (const policy of [
    { ...options, allowedRoleIds: [] as const },
    { ...options, allowedRoleIds: ["planner"] as const },
    { ...options, remainingRoleCalls: -1 }, { ...options, remainingRoleCalls: 1.5 },
    { ...options, remainingRoleCalls: undefined }, { ...options, remainingRoleCalls: 0 },
  ]) {
    const input = buildSupervisorDecisionInput(f.request, { ...policy, toolResults: f.toolResults() });
    expect(JSON.stringify(input.context.messages)).not.toContain("create_plan");
    expect(JSON.stringify(input.format)).not.toContain("create_plan");
    expect(validateJsonSchemaValue(input.format, { decision: proposal })).toBeDefined();
    expect(parseSupervisorDecisionOutput(envelope(proposal), input).ok).toBe(false);
  }
});

test.each([
  { route: "delegation", build: buildSupervisorDelegationInput, parse: parseSupervisorDelegationOutput },
  { route: "decision", build: buildSupervisorDecisionInput, parse: parseSupervisorDecisionOutput },
])("$route exposes exactly the available plan capacity and dispatches the first item", async ({ build, parse }) => {
  const f = await createCoreSkillContextFixture();
  const single = { ...proposal, plan: { ...plan, items: [first] } };
  const overBudget = { ...proposal, plan: { ...plan, items: [first, last, first] } };
  const directPlanner = { action: "invoke_role", roleId: "planner", objective: first.objective };
  const input = build(f.request, { ...options, toolResults: f.toolResults() });
  const policy = input.context.messages[0]!;
  expect(policy.role).toBe("system");
  expect(policy.content).toContain("create_plan");
  const guidance = buildSupervisorPlanGuidance(options.remainingRoleCalls).join("\n");
  expect(guidance).toMatch(/\S/);
  expect(policy.content).toContain(guidance);
  expect(validateJsonSchemaValue(input.format, { decision: proposal })).toBeUndefined();
  expect(parse(envelope(proposal), input)).toEqual({ ok: true, decision: accepted });
  for (const decision of [overBudget, directPlanner]) {
    expect(validateJsonSchemaValue(input.format, { decision })).toBeDefined();
    expect(parse(envelope(decision), input)).toMatchObject({ ok: false, stage: "domain_parser" });
  }

  const limited = build(f.request, { ...options, remainingRoleCalls: 1, toolResults: f.toolResults() });
  expect(validateJsonSchemaValue(limited.format, { decision: single })).toBeUndefined();
  expect(parse(envelope(single), limited)).toEqual({ ok: true, decision: {
    ...accepted, plannerPlan: { ...accepted.plannerPlan, plan: single.plan },
  } });
  expect(validateJsonSchemaValue(limited.format, { decision: proposal })).toBeDefined();
  expect(parse(envelope(proposal), limited)).toMatchObject({ ok: false, stage: "domain_parser" });
});

test("a catalog-free ordered batch retains explicit null scope for every ledger item", () => {
  const items = plan.items.map(({ title, objective }) => ({ title, objective }));
  const result = parseSupervisorDecisionOutput(envelope({ ...proposal, plan: { ...plan, items } }), {
    ...options, availableWorkerCapabilityCatalog: [],
  });
  expect(result).toEqual({ ok: true, decision: {
    action: "invoke_role", roleId: "worker", objective: first.objective,
    plannerPlan: { mode: "declare", selectedItemIndexes: [0],
      plan: { ...plan, items: items.map(item => ({ ...item, workerCapabilityScope: null })) } },
  } });
});

test("only the current plan handoff supplies historical work to the decision as an exact passive reference", async () => {
  const f = await createCoreSkillContextFixture();
  const root = activeCoreSkillCall(f.ledger);
  await commitSkillFixture(f.ledger, {
    authority: "active_role", type: "open_child", callerCallId: root.callId,
    roleId: "worker", workerSteeringVersion: 0, objective: first.objective,
    workerCapabilityScope: first.workerCapabilityScope, plannerPlan: accepted.plannerPlan,
  });
  async function yieldWorker(steeringVersion: number) {
    const child = activeCoreSkillCall(f.ledger);
    const committed = await commitSkillFixture(f.ledger, {
      authority: "runtime", type: "return_child", callerCallId: root.callId,
      childCallId: child.callId, outcome: "yielded", steeringVersion, summary: "User update received.",
    });
    const resume = projectRoleChildReturnContext(f.ledger, committed);
    return f.input({ resume }).context.messages;
  }
  const messages = await yieldWorker(1);
  expect(messages.filter(message => message.role === "user" && message.content === f.request.prompt)).toHaveLength(1);
  const references = messages.filter(message => message.content.includes("runtime_planner_retired_work_v1"));
  expect(references).toHaveLength(1);
  expect(references[0]?.role).toBe("system");
  expect(JSON.parse(references[0]!.content)).toMatchObject({ entries: [first, last], steeringVersion: 1, omittedCount: 0 });
  await f.open("worker");
  expect(JSON.stringify(await yieldWorker(2))).not.toContain("runtime_planner_retired_work_v1");
});

test("a resumed plan shows ordered return and execution facts once, including after memory lookup", async () => {
  const f = await createCoreSkillContextFixture();
  const root = activeCoreSkillCall(f.ledger);
  const open = { authority: "active_role", type: "open_child", callerCallId: root.callId,
    roleId: "worker", workerSteeringVersion: 0 };
  await commitSkillFixture(f.ledger, { ...open, objective: first.objective,
    workerCapabilityScope: first.workerCapabilityScope, plannerPlan: accepted.plannerPlan });
  const firstReturn = await f.finish();
  await commitSkillFixture(f.ledger, { ...open, objective: last.objective,
    workerCapabilityScope: last.workerCapabilityScope,
    plannerPlan: { mode: "select", itemIds: ["plan-call-1-item-2"] } });
  const child = activeCoreSkillCall(f.ledger);
  const begun = await commitSkillFixture(f.ledger, {
    type: "begin_capability_execution", authority: "active_role", callId: child.callId,
    invocationAttempt: child.activationCount, capabilityId: "fixture.edit", intent: "Update target.", controlsJson: "{}",
  });
  const executionId = begun.head.state.capabilityExecutions.at(-1)!.executionId;
  await commitSkillFixture(f.ledger, { type: "settle_capability_execution", authority: "runtime",
    callId: child.callId, executionId, outcome: "failed", summary: "Update failed.",
    exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { tool: "example", ok: false, error: "update_failed", content: "Update failed." } },
  });
  const failed = await commitSkillFixture(f.ledger, { authority: "runtime", type: "return_child",
    callerCallId: root.callId, childCallId: child.callId, outcome: "failed", summary: "Partial output only." });
  const lastReturn = projectRoleChildReturnContext(f.ledger, failed);
  const resumed = f.input({ resume: lastReturn });
  const recalled = f.input({ memoryRecallMessage: await f.recall() });
  for (const input of [resumed, recalled]) {
    const messages = input.context.messages;
    const parts = messages.filter(msg => msg.content.startsWith("{")).map(msg => JSON.parse(msg.content));
    expect(parts.filter(row => row.kind === "runtime_plan_progress_v1")).toMatchObject([{
      authority: "reference_data", batches: 1, items: [
        { title: "Inspect", resultRef: "result-1", status: "returned", succeeded: 0, failed: 0 },
        { title: "Save", resultRef: "result-2", status: "blocked", succeeded: 0, failed: 1 },
      ],
    }]);
    expect(parts.filter(row => row.kind === "runtime_child_result")).toMatchObject([
      { callerCallId: root.callId, childCallId: firstReturn.returnedChildCallId, outcome: "completed",
        delegatedObjective: first.objective, resultRef: firstReturn.returnedResultRef },
      { callerCallId: root.callId, childCallId: child.callId, outcome: "failed",
        delegatedObjective: last.objective, resultRef: lastReturn.returnedResultRef, summary: "Partial output only." },
    ]);
    expect(parts.some(row => row.action === "invoke_role")).toBe(false);
    expect(messages.filter(m => m.content === f.request.prompt)).toHaveLength(1);
  }
});
