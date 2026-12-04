import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { CapabilityDescriptor } from "../orchestration/capability-adapters/index.js";
import { buildImmediateOperationSupervisionEvidenceMessage } from "../context/operation-supervision-evidence.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/index.js";
import { createRoleCallLedger, type RoleCallLedger } from "../orchestration/role-calls/index.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import type { ModelGatewayClient } from "../ports.js";
import { INFORMATION_BASKET_CANDIDATES_KIND } from "../information-basket/candidate-context.js";
import type { RequestBasketCandidates } from "../information-basket/request-candidates.js";
import { selectCapabilityGroupsWithinBudget } from "../steps/execution-agent/capability-scope-budget.js";
import { readCapabilityWorkingSet, recordCapabilityWorkingSet } from "../steps/execution-agent/capability-working-set.js";
import { buildExecutionAgentInput } from "../steps/execution-agent/input.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { activeEvidenceCall, createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { executionPrefixCachePolicy } from "./support/execution-prefix-cache-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

// The fixture window is 32,000 tokens, so the scope budget is 9,600.
const LOADED_TOKENS: Readonly<Record<string, number>> = {
  "alpha.inspect": 4_000, "gamma.inspect": 2_000, "delta.inspect": 3_000,
  "heavy.small": 500, "heavy.large": 6_000, "huge.inspect": 12_000,
};
const LOADABLE_TOKENS = 50;
const BASE_INPUT_TOKENS = 3_000;
const descriptors: readonly CapabilityDescriptor[] = Object.keys(LOADED_TOKENS).map((capabilityId) => ({
  capabilityId, summary: `Inspect with ${capabilityId}.`, effect: "observation",
  catalogGroups: [capabilityId.split(".")[0]!],
  controls: { type: "object", properties: {}, required: [], additionalProperties: false },
}));
const CONTRACT_KIND = "runtime_execution_decision_contract_v1";
const CATALOG_KIND = "runtime_execution_capability_catalog_v1";
type Fixture = Awaited<ReturnType<typeof scopeFixture>>;

function reply(decision: Record<string, unknown>) {
  return { text: JSON.stringify({ decision }), meta: {} };
}

/** Capabilities the schema offers for invocation (full detail) and for loading. */
function offeredCapabilities(format: unknown) {
  const loaded = new Set<string>(), loadable = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) { node.forEach(visit); return; }
    if (!node || typeof node !== "object") return;
    const properties = (node as { properties?: Record<string, { enum?: string[]; items?: { enum?: string[] } }> }).properties;
    properties?.capabilityId?.enum?.forEach((id) => loaded.add(id));
    properties?.capabilityIds?.items?.enum?.forEach((id) => loadable.add(id));
    Object.values(node).forEach(visit);
  };
  visit(format);
  return { loaded: [...loaded].sort(), loadable: [...loadable].sort() };
}

/** Counts the base input, full detail per loaded capability and a small entry per loadable one. */
function countScopedInputTokens(format: unknown): number {
  const { loaded, loadable } = offeredCapabilities(format);
  return BASE_INPUT_TOKENS + loaded.reduce((total, id) => total + LOADED_TOKENS[id]!, 0) + loadable.length * LOADABLE_TOKENS;
}

async function scopeFixture(
  replies: readonly Record<string, unknown>[],
  basketCandidates?: RequestBasketCandidates,
) {
  const pending = [...replies];
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async () => reply(pending.shift() ?? { action: "respond" }));
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async (input) => ({
    inputTokens: countScopedInputTokens(input.format), profileId: "test", provider: "openai", model: "test",
    contextWindowTokens: 32000, source: "provider_input_token_count",
  }));
  const base = await createControlsEvidenceFixture({
    modelPolicy: executionPrefixCachePolicy,
    modelGatewayClient: { invoke, invokeRaw: vi.fn(), countInputTokens },
    workerCapabilityProvider: { getDescriptors: () => descriptors, getAdapters: () => [],
      ...(basketCandidates ? { getInformationBasketCandidates: () => basketCandidates } : {}) },
  });
  const ledger = createRoleCallLedger({ requestId: base.request.requestId, policy: base.ledger.current().policy });
  const created = await ledger.apply({ expectedHead: ledger.current(), command: { authority: "runtime", type: "create_root" } });
  if (!created.ok) throw new Error(`scope_budget_fixture_${created.code}`);
  return { ...base, ledger, invoke, countInputTokens };
}

async function commitScope(ledger: RoleCallLedger, mode: "open" | "extend", catalogGroupIds: readonly string[]) {
  const head = ledger.current(), call = activeEvidenceCall(head);
  const result = await ledger.apply({ expectedHead: head, command: {
    authority: "active_role", type: "update_capability_scope", callId: call.callId,
    invocationAttempt: call.activationCount, mode, catalogGroupIds,
  } });
  if (!result.ok) throw new Error(`scope_budget_fixture_${result.code}`);
}

function decisionOptions(f: Fixture) {
  const head = f.ledger.current();
  return { head, call: activeEvidenceCall(head), steeringSnapshot: f.steering.snapshot(),
    includeAcknowledgement: false, includeTitle: false, allowPlanner: false, allowAuditor: false };
}

function decide(f: Fixture) {
  return runExecutionAgentDecision(f.request, decisionOptions(f));
}

function decisionInput(f: Fixture, callIndex: number) {
  const input = f.invoke.mock.calls[callIndex]![0];
  const messages = input.messages as readonly ChatMessage[];
  const contract = runtimeCapsule(messages, CONTRACT_KIND)!;
  const offered = contract.offered as { catalogGroupIds: readonly string[]; loadableCapabilityIds?: readonly string[] };
  return { ...offeredCapabilities(input.format), contract, offered, messages,
    catalog: runtimeCapsule(messages, CATALOG_KIND), text: JSON.stringify(messages) };
}

function workingSet(f: Fixture) {
  return readCapabilityWorkingSet(f.request, activeEvidenceCall(f.ledger.current()).callId);
}

describe("capability scope budget selection", () => {
  const costs: Readonly<Record<string, number>> = { a: 4, b: 7, c: 2 };
  const measure = vi.fn(async (groupIds: readonly string[]) => groupIds.reduce((sum, id) => sum + costs[id]!, 0));
  // A block body: Vitest would run a returned mock as a teardown hook.
  beforeEach(() => { measure.mockClear(); });

  test("admits every requested group with one measurement when the whole request fits", async () => {
    await expect(selectCapabilityGroupsWithinBudget({ requestedGroupIds: ["a", "c"], budgetTokens: 6, measureScopeTokens: measure }))
      .resolves.toEqual({ admittedGroupIds: ["a", "c"], deferredGroupIds: [] });
    expect(measure).toHaveBeenCalledTimes(1);
  });

  test("admits in requested order and defers only the groups that do not fit", async () => {
    await expect(selectCapabilityGroupsWithinBudget({ requestedGroupIds: ["a", "b", "c"], budgetTokens: 6, measureScopeTokens: measure }))
      .resolves.toEqual({ admittedGroupIds: ["a", "c"], deferredGroupIds: ["b"] });
  });

  test("defers everything when no group fits", async () => {
    await expect(selectCapabilityGroupsWithinBudget({ requestedGroupIds: ["b", "a"], budgetTokens: 3, measureScopeTokens: measure }))
      .resolves.toEqual({ admittedGroupIds: [], deferredGroupIds: ["b", "a"] });
  });
});

/** Two identical settled reads leave a repetition notice bound to the next activation. */
async function repeatIdenticalRead(ledger: RoleCallLedger) {
  for (let round = 0; round < 2; round++) {
    const call = activeEvidenceCall(ledger.current());
    const begun = await ledger.apply({ expectedHead: ledger.current(), command: {
      authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "alpha.inspect", declaredEffect: "observation",
      intent: "Inspect the same target.", controlsJson: "{}", actionFingerprint: hash("repeated-read"),
    } });
    if (!begun.ok) throw new Error(`scope_budget_fixture_${begun.code}`);
    const executionId = begun.head.state.capabilityExecutions.at(-1)!.executionId;
    const settled = await ledger.apply({ expectedHead: ledger.current(), command: {
      authority: "runtime", type: "settle_capability_execution", callId: call.callId, executionId,
      outcome: "succeeded", observedEffect: "observation", outcomeFingerprint: "succeeded", summary: "Inspected.",
      exactResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
        result: { ok: true, tool: "alpha.inspect", output: "Same observation.", producedNewInformation: true } },
    } });
    if (!settled.ok) throw new Error(`scope_budget_fixture_${settled.code}`);
  }
}

describe("EA capability scope budget", () => {
  test("a scope that fits loads whole, with no load offer and no extra model call", async () => {
    const f = await scopeFixture([{ action: "open_capability_scope", catalogGroupIds: ["alpha", "gamma"] }]);

    await expect(decide(f)).resolves.toMatchObject({
      decision: { action: "open_capability_scope", catalogGroupIds: ["alpha", "gamma"] },
    });
    await commitScope(f.ledger, "open", ["alpha", "gamma"]);
    await decide(f);

    expect(f.invoke).toHaveBeenCalledTimes(2);
    const next = decisionInput(f, 1);
    expect(next.loaded).toEqual(["alpha.inspect", "gamma.inspect"]);
    expect(next.loadable).toEqual([]);
    expect(next.offered).not.toHaveProperty("loadableCapabilityIds");
    expect(next.contract).not.toHaveProperty("capabilityDetailBudget");
    expect(next.catalog).not.toHaveProperty("loadable");
    expect(next.text).not.toContain("load_capabilities");
  });

  test("a group that does not fit stays in scope and its capabilities become loadable", async () => {
    const f = await scopeFixture([{ action: "respond" }]);
    await commitScope(f.ledger, "open", ["alpha", "heavy", "gamma"]);

    await decide(f);

    const next = decisionInput(f, 0);
    expect(next.loaded).toEqual(["alpha.inspect", "gamma.inspect"]);
    expect(next.loadable).toEqual(["heavy.large", "heavy.small"]);
    expect(next.offered.loadableCapabilityIds).toEqual(["heavy.small", "heavy.large"]);
    expect(next.offered.catalogGroupIds).not.toContain("heavy");
    expect(next.catalog).toMatchObject({ loadable: {
      eligibility: "invocable_only_after_load_capabilities",
      capabilities: [{ capabilityId: "heavy.small" }, { capabilityId: "heavy.large" }],
    } });
    expect(next.text).toContain("select load_capabilities with its capabilityIds");
    expect(f.ledger.current().state.calls[0]!.workerCapabilityScope).toEqual({ catalogGroupIds: ["alpha", "heavy", "gamma"] });
  });

  test("a loadable capability cannot be invoked before it is loaded", async () => {
    const f = await scopeFixture([]);
    await commitScope(f.ledger, "open", ["alpha", "heavy"]);
    await decide(f);
    const head = f.ledger.current();
    const input = buildExecutionAgentInput(f.request, { ...decisionOptions(f), head, call: activeEvidenceCall(head) });
    const parse = (decision: Record<string, unknown>) =>
      parseStableExecutionAgentDecisionOutput(JSON.stringify({ decision }), input.contract, input.format);

    expect(parse({ action: "invoke_capability", capabilityId: "heavy.small", workingDirectory: null })).toMatchObject({ ok: false });
    expect(parse({ action: "load_capabilities", capabilityIds: ["alpha.inspect"] })).toMatchObject({ ok: false });
    expect(parse({ action: "load_capabilities", capabilityIds: ["heavy.small"] })).toMatchObject({ ok: true });
  });

  test("a load offers the capability in full to the next decision, which cannot load again", async () => {
    const f = await scopeFixture([
      { action: "load_capabilities", capabilityIds: ["heavy.small"] },
      { action: "respond" },
      { action: "respond" },
    ]);
    await commitScope(f.ledger, "open", ["alpha", "heavy", "gamma"]);

    await expect(decide(f)).resolves.toMatchObject({ decision: { action: "respond" } });

    expect(f.invoke).toHaveBeenCalledTimes(2);
    const afterLoad = decisionInput(f, 1);
    expect(afterLoad.loaded).toEqual(["alpha.inspect", "gamma.inspect", "heavy.small"]);
    expect(afterLoad.loadable).toEqual([]);
    expect(afterLoad.text).not.toContain("load_capabilities");
    await decide(f);
    expect(decisionInput(f, 2).loadable).toEqual(["heavy.large"]);
  });

  test("a load unloads the fewest least recently used capabilities and keeps them loadable", async () => {
    const f = await scopeFixture([{ action: "load_capabilities", capabilityIds: ["heavy.large"] }, { action: "respond" }]);
    await commitScope(f.ledger, "open", ["gamma", "alpha", "delta", "heavy"]);
    const callId = activeEvidenceCall(f.ledger.current()).callId;
    recordCapabilityWorkingSet(f.request, {
      callId, evaluatedCatalogGroupIds: ["gamma", "alpha", "delta", "heavy"],
      loadedCapabilityIds: ["gamma.inspect", "alpha.inspect", "delta.inspect"],
      unfitCapabilityIds: [], loadedByPreviousDecision: false,
    });

    await decide(f);

    expect(workingSet(f)?.loadedCapabilityIds).toEqual(["delta.inspect", "heavy.large"]);
    expect(decisionInput(f, 1).loaded).toEqual(["delta.inspect", "heavy.large"]);
    await decide(f);
    expect(decisionInput(f, 2).loadable).toEqual(["alpha.inspect", "gamma.inspect", "heavy.small"]);
  });

  test("a capability that does not fit even alone is reported and no longer offered", async () => {
    const f = await scopeFixture([{ action: "load_capabilities", capabilityIds: ["huge.inspect"] }, { action: "respond" }]);
    await commitScope(f.ledger, "open", ["alpha", "huge"]);

    await decide(f);

    const next = decisionInput(f, 1);
    expect(next.loaded).toEqual(["alpha.inspect"]);
    expect(next.contract.capabilityDetailBudget).toMatchObject({
      unloadableCapabilityIds: ["huge.inspect"], reason: "detail_exceeds_context_window_budget_even_alone",
    });
    await decide(f);
    expect(decisionInput(f, 2).loadable).toEqual([]);
  });

  test("the working set follows the committed scope, so a resumed request evaluates it before deciding", async () => {
    const f = await scopeFixture([{ action: "respond" }, { action: "respond" }]);
    await commitScope(f.ledger, "open", ["alpha"]);
    await decide(f);
    await commitScope(f.ledger, "extend", ["heavy"]);

    await decide(f);

    expect(decisionInput(f, 1).loaded).toEqual(["alpha.inspect"]);
    expect(decisionInput(f, 1).loadable).toEqual(["heavy.large", "heavy.small"]);
    expect(workingSet(f)?.evaluatedCatalogGroupIds).toEqual(["alpha", "heavy"]);
  });

  test("the scope is measured while a repetition notice is bound to the activation", async () => {
    const f = await scopeFixture([{ action: "respond" }]);
    await commitScope(f.ledger, "open", ["alpha", "gamma"]);
    await repeatIdenticalRead(f.ledger);
    const head = f.ledger.current();
    expect(buildImmediateOperationSupervisionEvidenceMessage(head, activeEvidenceCall(head))).toBeDefined();

    await expect(decide(f)).resolves.toMatchObject({ decision: { action: "respond" } });
    expect(decisionInput(f, 0).loaded).toEqual(["alpha.inspect", "gamma.inspect"]);
  });

  test("measures only scope-bound tokens, so other context does not consume the budget", async () => {
    const f = await scopeFixture([{ action: "respond" }]);
    await commitScope(f.ledger, "open", ["heavy", "gamma"]);
    f.countInputTokens.mockImplementation(async (input) => ({
      inputTokens: countScopedInputTokens(input.format) + 10_000, profileId: "test", provider: "openai",
      model: "test", contextWindowTokens: 32000, source: "provider_input_token_count",
    }));

    // The whole input is 21,500 tokens; heavy + gamma use 8,500 of the 9,600 scope budget.
    await decide(f);
    expect(decisionInput(f, 0).loaded).toEqual(["gamma.inspect", "heavy.large", "heavy.small"]);
    expect(decisionInput(f, 0).loadable).toEqual([]);
  });

  test("a load superseded by steering during measurement changes nothing", async () => {
    const f = await scopeFixture([{ action: "respond" }]);
    await commitScope(f.ledger, "open", ["alpha", "heavy"]);
    await decide(f);
    const before = workingSet(f);
    expect(before?.loadedCapabilityIds).toEqual(["alpha.inspect"]);
    f.invoke.mockImplementationOnce(async () => reply({ action: "load_capabilities", capabilityIds: ["heavy.small"] }));
    let counted = 0;
    f.countInputTokens.mockImplementation(async (input) => {
      counted += 1;
      // The first count admits the decision input; steering arrives while the load is measured.
      if (counted === 2) f.steering.append({ steerId: "steer-during-load-measurement", text: "Use only alpha." });
      return { inputTokens: countScopedInputTokens(input.format), profileId: "test", provider: "openai",
        model: "test", contextWindowTokens: 32000, source: "provider_input_token_count" };
    });

    await expect(decide(f)).rejects.toMatchObject({ name: "ModelStepSteeringSupersededError" });
    // The decision admission, then the load: the closed input and two candidates (all evictable unloaded, none).
    expect(counted).toBe(4);
    expect(workingSet(f)).toEqual(before);
  });

  test("leaves headroom-dependent discovery out of both scope measurements", async () => {
    const f = await scopeFixture([{ action: "respond" }], {
      requestId: "controls-evidence-test", steeringVersion: 0, discoveryRevision: 1,
      result: { status: "found", omittedCount: 0, sources: [{
        sourceId: "basket-a8c4c17f-5e8a-4af9-8ee4-cd89b137f497", expectedRevision: 7, displayName: "plan.md",
        path: "/registered/plan.md", score: 0.9, matches: [{ chunkId: "chunk-1", startChar: 0, endChar: 10 }], excerpt: "body",
      }] },
    });
    await commitScope(f.ledger, "open", ["alpha"]);
    const carriesDiscovery = (messages: unknown) => JSON.stringify(messages).includes(INFORMATION_BASKET_CANDIDATES_KIND);

    await decide(f);

    expect(carriesDiscovery(f.invoke.mock.calls[0]![0].messages)).toBe(true);
    expect(f.countInputTokens.mock.calls.map(([input]) => carriesDiscovery(input.messages))).toEqual([false, false, true]);
  });

  test("does not measure the scope again once every scope group is evaluated", async () => {
    const f = await scopeFixture([{ action: "respond" }, { action: "respond" }]);
    await commitScope(f.ledger, "open", ["alpha"]);
    await decide(f);
    f.countInputTokens.mockClear();

    await expect(decide(f)).resolves.toMatchObject({ decision: { action: "respond" } });

    expect(f.countInputTokens).toHaveBeenCalledOnce();
  });
});
