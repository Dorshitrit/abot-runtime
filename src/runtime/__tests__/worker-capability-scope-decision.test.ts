import { describe, expect, test } from "vitest";
import {
  parseRoleCallWorkerCapabilityScope,
  ROLE_CALL_WORKER_CAPABILITY_CATALOG_GROUP_LIMIT,
} from "../orchestration/role-calls/index.js";
import type { WorkerCapabilityCatalogGroup } from "../orchestration/worker-capabilities/index.js";
import {
  createWorkerCapabilityScopeDecisionContract,
  parseWorkerCapabilityScopeDecision,
} from "../steps/worker-capability-scope-decision.js";
import { parseSupervisorDecisionOutput } from "../steps/supervisor-decision/parser.js";
import { parseSupervisorDelegationOutput } from "../steps/supervisor-decision/delegation-contract.js";

function catalog(ids: readonly string[]): readonly WorkerCapabilityCatalogGroup[] {
  return ids.map((groupId) => ({
    groupId,
    memberCount: 1,
    effects: ["mutation"],
  }));
}

const availableCatalog = catalog(["read", "write"]);
const contract = createWorkerCapabilityScopeDecisionContract(availableCatalog);
const repeatedScope = { catalogGroupIds: ["write", "read", "write", "read"] };
const normalizedScope = { catalogGroupIds: ["write", "read"] };

function parseWorkerAssignment(
  route: "planned" | "direct",
  scope: unknown,
  offeredCatalog = availableCatalog,
) {
  const assignment = {
    objective: "Create the requested artifact.",
    ...(scope === undefined ? {} : { workerCapabilityScope: scope }),
  };
  const decision = route === "planned"
    ? { action: "create_plan", plan: { summary: assignment.objective, items: [{ title: "Create", ...assignment }] } }
    : { action: "invoke_role", roleId: "worker", ...assignment };
  return parseSupervisorDecisionOutput(JSON.stringify({ decision }), {
    allowedRoleIds: ["worker"], remainingRoleCalls: 2,
    availableWorkerCapabilityCatalog: offeredCatalog,
  });
}

describe("Worker scope model-output normalization", () => {
  test("preserves first occurrence order and does not mutate the model selection", () => {
    const original = structuredClone(repeatedScope);
    const parsed = parseWorkerCapabilityScopeDecision(repeatedScope, contract);
    expect(parsed).toEqual(normalizedScope);
    expect(repeatedScope).toEqual(original);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed?.catalogGroupIds)).toBe(true);
    expect(parseWorkerCapabilityScopeDecision(normalizedScope, contract)).toEqual(
      normalizedScope,
    );
  });

  test("keeps the canonical scope parser strict", () => {
    expect(parseRoleCallWorkerCapabilityScope(repeatedScope)).toBeUndefined();
    const normalized = parseWorkerCapabilityScopeDecision(repeatedScope, contract);
    expect(parseRoleCallWorkerCapabilityScope(normalized)).toEqual(normalizedScope);
  });

  test.each([
    null,
    undefined,
    [],
    "write",
    {},
    { catalogGroupIds: "write" },
    { catalogGroupIds: [] },
    { catalogGroupIds: ["unknown", "unknown"] },
    { catalogGroupIds: ["write", "unknown", "write"] },
    { catalogGroupIds: [" write", " write"] },
    { catalogGroupIds: ["write", null, "write"] },
    { catalogGroupIds: [1, 1] },
    { catalogGroupIds: [{ groupId: "write" }] },
    { catalogGroupIds: ["write", "write"], extra: true },
    Object.create({ catalogGroupIds: ["write", "write"] }),
  ])("still rejects malformed or unoffered scope %j", (scope) => {
    expect(parseWorkerCapabilityScopeDecision(scope, contract)).toBeUndefined();
  });

  test("applies the existing scope bound after repeated selections are removed", () => {
    const ids = Array.from(
      { length: ROLE_CALL_WORKER_CAPABILITY_CATALOG_GROUP_LIMIT + 1 },
      (_, index) => `group-${index}`,
    );
    const boundedContract = createWorkerCapabilityScopeDecisionContract(catalog(ids));
    const withinLimit = ids.slice(0, ROLE_CALL_WORKER_CAPABILITY_CATALOG_GROUP_LIMIT);
    expect(parseWorkerCapabilityScopeDecision({
      catalogGroupIds: [...withinLimit, ...withinLimit],
    }, boundedContract)).toEqual({ catalogGroupIds: withinLimit });
    expect(parseWorkerCapabilityScopeDecision({
      catalogGroupIds: [...ids, ...ids],
    }, boundedContract)).toBeUndefined();
  });

  test("does not create a scope when no catalog is offered", () => {
    const empty = createWorkerCapabilityScopeDecisionContract([]);
    expect(empty).toEqual({ catalogGroupIds: [], required: false });
    expect(parseWorkerCapabilityScopeDecision(repeatedScope, empty)).toBeUndefined();
  });
});

describe.each(["planned", "direct"] as const)("%s decision scope", (route) => {
  test("accepts repeated offered IDs before canonical child admission", () => {
    expect(parseWorkerAssignment(route, repeatedScope)).toMatchObject({
      ok: true,
      decision: { workerCapabilityScope: normalizedScope },
    });
    expect(parseWorkerAssignment(route, normalizedScope)).toMatchObject({
      ok: true,
      decision: { workerCapabilityScope: normalizedScope },
    });
  });

  test.each([
    undefined,
    { catalogGroupIds: [] },
    { catalogGroupIds: ["write", "unknown", "write"] },
    { catalogGroupIds: ["write", false, "write"] },
    { catalogGroupIds: ["write", "write"], extra: true },
  ])("preserves domain rejection for invalid scope %j", (scope) => {
    expect(parseWorkerAssignment(route, scope)).toMatchObject({
      ok: false,
      stage: "domain_parser",
      issues: expect.arrayContaining([expect.objectContaining({
        code: route === "planned" ? "planner_worker_capability_scope_invalid" : "supervisor_worker_capability_scope_invalid",
        path: route === "planned" ? "decision.plan.items.0.workerCapabilityScope.catalogGroupIds" :
          "decision.workerCapabilityScope.catalogGroupIds",
      })]),
    });
  });

  test("preserves empty-catalog scope admission rules", () => {
    expect(parseWorkerAssignment(route, undefined, [])).toMatchObject({ ok: true });
    expect(parseWorkerAssignment(route, repeatedScope, [])).toMatchObject({
      ok: false,
      stage: "domain_parser",
    });
  });
});

test("a Supervisor plan normalizes repeated group IDs on every item before dispatch", () => {
  const items = ["index.html", "styles.css", "app.js", "products.json"].map((file) => ({
    title: `Create ${file}`,
    objective: `Create the requested ${file} artifact.`,
  }));
  const parsed = parseSupervisorDecisionOutput(JSON.stringify({
    decision: {
      action: "create_plan",
      plan: {
        summary: "Create the four requested shop artifacts.",
        items: items.map(item => ({ ...item, workerCapabilityScope: repeatedScope })),
      },
    },
  }), {
    allowedRoleIds: ["worker"], remainingRoleCalls: 8,
    availableWorkerCapabilityCatalog: availableCatalog,
  });
  expect(parsed).toMatchObject({
    ok: true,
    decision: {
      workerCapabilityScope: normalizedScope,
      plannerPlan: {
        mode: "declare", selectedItemIndexes: [0],
        plan: { items: items.map(item => ({ ...item, workerCapabilityScope: normalizedScope })) },
      },
    },
  });
});


describe("complete worker group selection", () => {
  const offered = catalog(["read", "write", "exec", "knowledge", "automations"]);
  const allContract = createWorkerCapabilityScopeDecisionContract(offered);
  const selected = ["exec", "knowledge", "write", "automations", "read"];
  const complete = { catalogGroupIds: selected };

  test("keeps every selected group in model order without mutation", () => {
    const input = { catalogGroupIds: [...selected] };
    const before = structuredClone(input);
    const catalogBefore = structuredClone(offered);
    const contractBefore = structuredClone(allContract);
    const parsed = parseWorkerCapabilityScopeDecision(input, allContract);
    expect(parsed).toEqual(complete);
    expect(parseRoleCallWorkerCapabilityScope(parsed)).toEqual(complete);
    expect(Object.isFrozen(parsed)).toBe(true);
    expect(Object.isFrozen(parsed?.catalogGroupIds)).toBe(true);
    expect(input).toEqual(before);
    expect(offered).toEqual(catalogBefore);
    expect(allContract).toEqual(contractBefore);
  });

  test("deduplicates and preserves first occurrences", () => {
    expect(parseWorkerCapabilityScopeDecision({
      catalogGroupIds: ["exec", "exec", "knowledge", "write", ...selected],
    }, allContract)).toEqual(complete);
  });

  test("keeps all groups in a partial selection", () => {
    const partial = { catalogGroupIds: selected.slice(0, 4) };
    expect(parseWorkerCapabilityScopeDecision(partial, allContract)).toEqual(partial);
  });

  test.each([1, 2, 3, 4, 5])("preserves all selections from a catalog of %i groups", (size) => {
    const ids = selected.slice(0, size);
    const small = createWorkerCapabilityScopeDecisionContract(catalog(ids));
    const input = { catalogGroupIds: [...ids].reverse() };
    expect(parseWorkerCapabilityScopeDecision(input, small)).toEqual(input);
  });

  test.each([
    { catalogGroupIds: ["exec", "knowledge", "write", "automations", "unknown"] },
    { catalogGroupIds: ["exec", "knowledge", "write", "automations", null] },
    { catalogGroupIds: ["exec", "knowledge", "write", "automations", " read"] },
    { catalogGroupIds: selected, extra: true },
  ])("validates the entire selection: %j", (input) => {
    expect(parseWorkerCapabilityScopeDecision(input, allContract)).toBeUndefined();
  });

  test("does not rescue a full selection above the canonical limit", () => {
    const ids = Array.from({ length: ROLE_CALL_WORKER_CAPABILITY_CATALOG_GROUP_LIMIT + 1 },
      (_, index) => `group-${index}`);
    expect(parseWorkerCapabilityScopeDecision({ catalogGroupIds: ids },
      createWorkerCapabilityScopeDecisionContract(catalog(ids)))).toBeUndefined();
  });

  test.each(["planned", "direct"] as const)("preserves the full selection through the %s decision parser", (route) => {
    expect(parseWorkerAssignment(route, { catalogGroupIds: selected }, offered)).toMatchObject({
      ok: true, decision: { workerCapabilityScope: complete },
    });
    const partial = { catalogGroupIds: selected.slice(0, 4) };
    expect(parseWorkerAssignment(route, partial, offered)).toMatchObject({
      ok: true, decision: { workerCapabilityScope: partial },
    });
    expect(parseWorkerAssignment(route, {
      catalogGroupIds: [...selected.slice(0, 4), "unknown"],
    }, offered)).toMatchObject({ ok: false, stage: "domain_parser" });
  });

  test("preserves the full selection during initial Supervisor delegation", () => {
    const decision = {
      action: "invoke_role", roleId: "worker", objective: "Create the requested artifact.",
      workerCapabilityScope: { catalogGroupIds: selected },
    };
    const options = { allowedRoleIds: ["worker"] as const, availableWorkerCapabilityCatalog: offered };
    expect(parseSupervisorDelegationOutput(JSON.stringify({ decision }), options)).toMatchObject({
      ok: true, decision: { workerCapabilityScope: complete },
    });
    expect(parseSupervisorDelegationOutput(JSON.stringify({ decision: {
      ...decision, workerCapabilityScope: { catalogGroupIds: [...selected.slice(0, 4), "unknown"] },
    } }), options)).toMatchObject({ ok: false, stage: "domain_parser" });
  });
});
