import { expect, it, vi } from "vitest";
import type { ToolExecutionContext, ToolModuleDeclaration } from "../../capabilities/tool-types.js";
import { createRegisteredToolWorkerCapabilityProvider } from "../adapters/registered-tool-worker-capabilities.js";
import { createConfiguredToolRegistry } from "../capabilities/configured-tool-registry.js";
import { CORE_TOOL_CONTRACTS } from "../capabilities/core-tool-contracts.js";
import { findToolMatches, TOOL_SEARCH_RESULT_LIMIT } from "../orchestration/capability-adapters/tool-search.js";
import { projectDiscoveredCapabilityScope } from "../steps/execution-agent/capability-scope.js";
import { resolveExecutionAgentNestedOperationAdmission as admission } from "../steps/execution-agent/code-mode-scope.js";
import type { RoleCallFrame } from "../orchestration/role-calls/index.js";
import { bindNestedOperationAdmission } from "../request/nested-operation-admission.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import type { RequestCapabilityExecutionView } from "../request/execution-scope.js";
import { createTestRequestExecutionScopeWithCapabilities } from "./support/request-execution-scope.js";
import { targetEaSeed } from "./support/system-target-ea-script.js";

const contract = CORE_TOOL_CONTRACTS.codeMode;
const codeModeId = contract.normalInvocation.operations[0]!.operationId;
const call: RoleCallFrame = {
  callId: "call-1", parentCallId: null, roleId: "supervisor", depth: 0, objective: null, status: "active",
  dependencyResultRefs: [], childCallIds: [], activationCount: 1, resultRef: null,
  workerCapabilityScope: { catalogGroupIds: ["books"] },
};

function scopeFixture() {
  const observe = vi.fn<(context?: ToolExecutionContext) => void>();
  const definition = (name: string, groups: string[]) => ({ name, catalogGroups: groups, routingCapability: "semantic_lookup" as const });
  const implementation: ToolModuleDeclaration["implementation"] = async (_params, context) => {
    observe(context);
    return { ok: true, content: "ok", producedNewInformation: true };
  };
  const reads: ToolModuleDeclaration[] = [
    ["read_title", "books"], ["read_index", "books"], ["read_author", "authors"], ["direct_only_read", "books"],
  ].map(([id, group]) => ({
    definition: definition(id, [group]), implementation,
    normalInvocation: { version: 1, operations: [{ operationId: id, summary: id,
      effect: "read_only", approval: "request_policy",
      input: { type: "object", properties: {}, required: [], additionalProperties: false },
    }] },
  }));
  const registry = createConfiguredToolRegistry(undefined, [...reads, {
    definition: definition(contract.name, ["books", "authors"]),
    normalInvocation: contract.normalInvocation, implementation,
  }]);
  const seed = targetEaSeed(vi.fn(), "full_access");
  const policy = resolveRequestExecutionPolicy("execution-agent-v1");
  const scope = createTestRequestExecutionScopeWithCapabilities(seed, request => ({
    ...createRegisteredToolWorkerCapabilityProvider<RequestCapabilityExecutionView>({
      getRequestToolRegistry: () => registry, sessionId: request.sessionId, requestId: request.requestId,
      nextApprovalId: () => "unused", abortSignal: request.abortSignal, toolPermissionMode: request.toolPermissionMode,
    }),
    getCodeModeOperationIds: () => ["read_title", "read_index", "read_author"],
  }), { executionPolicy: policy });
  const adapters = scope.workerCapabilities.provider.getAdapters();
  const nested = adapters.find(adapter => adapter.descriptor.capabilityId === codeModeId)!;
  const ordinary = adapters.find(adapter => adapter.descriptor.capabilityId === "read_title")!;
  const input = { executionId: "effect-1", context: scope.workerCapabilities.executionContext,
    call, controls: { script: "fixture" }, settledCapabilityResults: [] };
  return { observe, scope, adapters, nested, ordinary, input };
}

it("binds only the reads selected at entry to the nested adapter", async () => {
  const { observe, scope, adapters, nested, ordinary, input } = scopeFixture();
  const offered = { ...call, capabilityDiscovery: { query: "read", capabilityIds: ["read_title", "read_index", "direct_only_read"] } };
  const selected = { action: "invoke_capability" as const, capabilityId: codeModeId, controls: input.controls };
  const bound = bindNestedOperationAdmission(adapters, admission(scope, offered, selected, ["read_title"]));
  const scopedNested = bound.find(adapter => adapter.descriptor.capabilityId === codeModeId)!;
  expect(scopedNested).not.toBe(nested);
  expect(bound.find(adapter => adapter.descriptor.capabilityId === "read_title")).toBe(ordinary);
  const prepared = await scopedNested.prepare!({ ...input, preparationId: "prepare" });
  expect(JSON.stringify(prepared.snapshot)).not.toContain("admittedOperationIds");
  await prepared.execute(input.executionId);
  const authority = observe.mock.calls[0][0]?.executionAuthority;
  expect(authority?.admittedOperationIds).toEqual(["read_title"]);
  expect(Object.isFrozen(authority?.admittedOperationIds)).toBe(true);
  await ordinary.execute({ ...input, controls: {} });
  expect(observe.mock.calls[1][0]?.executionAuthority).not.toHaveProperty("admittedOperationIds");
});

it("withholds nested authority without an eligible selection on the active EA root", () => {
  const { scope, adapters, input } = scopeFixture();
  const selected = { action: "invoke_capability" as const, capabilityId: codeModeId, controls: input.controls };
  const offered = { ...call, capabilityDiscovery: { query: "read", capabilityIds: [codeModeId, "read_title", "direct_only_read"] } };
  expect(admission(scope, { ...offered, workerCapabilityScope: undefined }, selected, ["read_title"])).toBeUndefined();
  expect(admission(scope, { ...offered, parentCallId: "parent" }, selected, ["read_title"])).toBeUndefined();
  expect(admission(scope, offered, { ...selected, capabilityId: "read_title" }, ["read_title"])).toBeUndefined();
  for (const ids of [[], ["read_author"], ["direct_only_read"], [codeModeId],
    ["read_title", "read_title"], ["read_title", "read_author"]]) {
    expect(admission(scope, offered, selected, ids)).toBeUndefined();
  }
  expect(bindNestedOperationAdmission(adapters, admission(scope, call, selected, ["read_title"]))).toBe(adapters);
});

it("offers direct reads and eligible entry IDs until entry selects the wrapper", () => {
  const { scope } = scopeFixture();
  const provider = scope.workerCapabilities.provider;
  const catalog = provider.getDescriptors(), eligible = provider.getCodeModeOperationIds!();
  const exact = findToolMatches(catalog, "READ_TITLE").map(tool => tool.capabilityId);
  expect(exact).toEqual(["read_title"]);
  const discovered = { ...call, capabilityDiscovery: { query: "READ_TITLE", capabilityIds: exact } };
  const scoped = projectDiscoveredCapabilityScope(discovered, catalog, eligible);
  expect(scoped.capabilities.map(tool => tool.capabilityId)).toEqual(exact);
  expect(scoped.codeModeEntryOperationIds).toEqual(exact);
  expect(scoped.codeModeOperationIds).toEqual([]);
  const entered = projectDiscoveredCapabilityScope(discovered, catalog, eligible, exact);
  expect(entered.capabilities.map(tool => tool.capabilityId)).toEqual([codeModeId]);
  expect(entered.codeModeOperationIds).toEqual(exact);

  const mixed = { ...call, capabilityDiscovery: { query: "read", capabilityIds: ["read_title", "direct_only_read", "read_author", codeModeId] } };
  const projected = projectDiscoveredCapabilityScope(mixed, catalog, eligible);
  expect(projected.capabilities.map(tool => tool.capabilityId)).toEqual(["read_title", "direct_only_read"]);
  expect(projected.codeModeEntryOperationIds).toEqual(["read_title"]);
});

it("preserves all ten ranked direct matches when Code Mode entry is offered", () => {
  const { ordinary, nested } = scopeFixture();
  const reads = Array.from({ length: TOOL_SEARCH_RESULT_LIMIT + 1 }, (_, index) => ({
    ...ordinary.descriptor, capabilityId: "lookup_book_" + index, summary: "Lookup book",
  }));
  const catalog = [...reads, nested.descriptor];
  const ranked = Object.freeze(findToolMatches(catalog, "lookup book").map(tool => tool.capabilityId));
  expect(ranked).toHaveLength(TOOL_SEARCH_RESULT_LIMIT);
  const discovered = { ...call, capabilityDiscovery: { query: "lookup book", capabilityIds: ranked } };
  const projected = projectDiscoveredCapabilityScope(discovered, catalog, [ranked[0]!]);
  expect(projected.capabilities.map(tool => tool.capabilityId)).toEqual(ranked);
  expect(projected.codeModeEntryOperationIds).toEqual([ranked[0]]);
});

it("keeps ineligible reads direct even when an old checkpoint includes the wrapper", () => {
  const { scope } = scopeFixture();
  const provider = scope.workerCapabilities.provider;
  for (const capabilityIds of [["direct_only_read"], [codeModeId, "direct_only_read"]]) {
    const discovered = { ...call, capabilityDiscovery: { query: "read", capabilityIds } };
    const projected = projectDiscoveredCapabilityScope(discovered, provider.getDescriptors(), provider.getCodeModeOperationIds!());
    expect(projected.capabilities.map(tool => tool.capabilityId)).toEqual(["direct_only_read"]);
    expect(projected.codeModeEntryOperationIds).toEqual([]);
    expect(projected.codeModeOperationIds).toEqual([]);
  }
});
