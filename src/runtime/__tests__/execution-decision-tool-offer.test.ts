import { afterEach, beforeEach, expect, test } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { runRequestRunner } from "../request/runner.js";
import { projectDecisionToolOffer } from "../steps/execution-agent/decision-tool-offer.js";
import { createControlsEvidenceFixture, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { stableReadCapability, stableWriteCapability } from "./support/stable-decision-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => resetDebugLoggerConfig());

const reads = ["active", "archive", "linked", "unused"].map(name => ({
  ...stableReadCapability, capabilityId: "fixture_" + name,
}));
const tools = [...reads, stableWriteCapability];
const ids = tools.map(tool => tool.capabilityId);
const scope = {
  capabilities: tools, authorizedCapabilities: tools, searchCatalog: tools,
  remainingExecutions: 18, allowToolSearch: true,
};
const execution = { callId: "root", invocationAttempt: 2, capabilityId: ids[0], status: "settled" } as const;
const input = {
  call: { callId: "root", activationCount: 3, capabilityDiscovery: { query: "fixture", capabilityIds: ids } },
  executions: [execution, { ...execution, callId: "child", capabilityId: ids[1] }],
  budget: { contextWindowTokens: 32_000 },
  guidance: [{ capabilityId: ids[1], guidance: "Archived guidance. ".repeat(400) }],
};

test("reducing the live decision keeps used tools without changing the authorized or searchable sets", () => {
  const offer = projectDecisionToolOffer(scope, {
    ...input,
    executions: [...input.executions, { ...execution, capabilityId: ids[4] }],
  });
  expect(offer.capabilities.map(t => t.capabilityId)).toEqual([ids[0], ids[4]]);
  expect(offer.indexedToolIds).toEqual(ids.slice(1, 4));
  expect(offer.authorizedCapabilities).toBe(scope.authorizedCapabilities);
  expect(offer.searchCatalog).toBe(scope.searchCatalog);
  expect(input.call.capabilityDiscovery.capabilityIds).toHaveLength(5);
  expect(scope.capabilities).toHaveLength(5);
});

test("a fresh search, small offers and large windows keep their live contracts", () => {
  const fresh = { ...input.call, capabilityDiscovery: { ...input.call.capabilityDiscovery } };
  expect(projectDecisionToolOffer(scope, { ...input, call: fresh, executions: [] })).toBe(scope);
  expect(projectDecisionToolOffer(scope, { ...input, guidance: [] })).toBe(scope);
  expect(projectDecisionToolOffer(scope, { ...input, budget: { contextWindowTokens: 256_000 } })).toBe(scope);
});

test("at 32K a consumed offer keeps staged arguments and payloads while indexing unused direct tools", () => {
  const direct = (capabilityId: string) => ({
    capabilityId, summary: capabilityId, controls: stableReadCapability.controls,
  });
  const staged = {
    ...direct("fixture_staged"), controls: stableWriteCapability.controls, selectionControlIds: ["path"],
  };
  const author = {
    ...direct("fixture_author"), selectionControlIds: ["path"],
    preparedPayloadSource: true as const, requiresPayloadAuthoringObjective: true as const,
  };
  const capabilities = [direct(ids[0]), direct(ids[1]), direct(ids[2]), staged, author];
  const capabilityIds = capabilities.map(tool => tool.capabilityId);
  const offer = projectDecisionToolOffer({
    ...scope, capabilities, authorizedCapabilities: capabilities, searchCatalog: capabilities,
  }, {
    ...input,
    call: { ...input.call, capabilityDiscovery: { query: "fixture", capabilityIds } },
  });
  expect(offer.capabilities.map(tool => tool.capabilityId)).toEqual([
    ids[0], staged.capabilityId, author.capabilityId,
  ]);
  expect(offer.indexedToolIds).toEqual([ids[1], ids[2]]);
});

test("a declared companion read stays usable while expensive unrelated reads remain indexed at 32K", () => {
  const search = { operationId: ids[4], relatedRead: ids[2], selectTarget: () => {} };
  const offer = projectDecisionToolOffer(scope, {
    ...input, search, executions: [...input.executions, { ...execution, capabilityId: ids[4] }],
  });
  expect(offer.capabilities.map(t => t.capabilityId)).toEqual([ids[0], ids[2], ids[4]]);
  expect(offer.indexedToolIds).toEqual([ids[1], ids[3]]);
  expect(offer.authorizedCapabilities).toBe(scope.authorizedCapabilities);
});

test("an unrelated activation cannot reopen the same read contracts, a fresh identical search can", () => {
  const discovery = { ...input.call.capabilityDiscovery };
  const call = { ...input.call, capabilityDiscovery: discovery };
  const first = projectDecisionToolOffer(scope, { ...input, call });
  expect(first.indexedToolIds).toContain(ids[1]);
  const later = { ...call, activationCount: call.activationCount + 1 };
  expect(projectDecisionToolOffer(scope, { ...input, call: later })).toEqual(first);
  const refreshed = { ...later, capabilityDiscovery: { ...discovery } };
  expect(projectDecisionToolOffer(scope, { ...input, call: refreshed })).toBe(scope);
});

test("new matches and staged operations survive a miss without reopening expensive earlier matches", () => {
  const discovery = { ...input.call.capabilityDiscovery, latestMatchCount: 1 };
  const call = { ...input.call, activationCount: 4, capabilityDiscovery: discovery };
  const next = projectDecisionToolOffer(scope, { ...input, call });
  expect(next.indexedToolIds).toEqual(ids.slice(1, 4));
  expect(next.capabilities).toEqual([reads[0], stableWriteCapability]);
  const miss = { ...discovery, lastMiss: { query: "missing", activationCount: 5 } };
  expect(projectDecisionToolOffer(scope, { ...input, call: { ...call, activationCount: 5, capabilityDiscovery: miss } }))
    .toEqual(next);
});

test("EA reopens an indexed read by exact ID without executing it or forgetting the original reader", async () => {
  const executed: string[] = [];
  const marker = "ARCHIVE_CONTROLS_SENTINEL";
  const fixture = await createControlsEvidenceFixture({
    workerCapabilityProvider: {
      getDescriptors: () => reads,
      getExecutionGuidance: async id => id === ids[1] ? marker + " archive".repeat(1100) : "",
      getAdapters: () => reads.map(descriptor => ({ descriptor, execute: async () => {
        executed.push(descriptor.capabilityId);
        return { outcome: "succeeded", summary: "Observed." };
      } })),
    },
  });
  const reply = (decision: unknown) => ({ text: JSON.stringify({ decision }), meta: {} });
  const read = (capabilityId: string) => ({ action: "invoke_capability", capabilityId, selectionControls: { path: "report" } });
  let turn = 0;
  fixture.invoke.mockImplementation(async step => {
    if (step.modelStep === "execution.response") return { text: "Done.", meta: {} };
    expect(step.modelStep).toBe("execution.decision");
    if (++turn === 1) return reply({ action: "search_tools", query: "fixture" });
    const schema = JSON.stringify(step.format);
    const visible = JSON.stringify(step.messages);
    const offer = runtimeCapsule(step.messages, "runtime_tool_search_results_v1");
    expect(schema).toContain(ids[0]);
    if (turn === 2) {
      expect(schema).toContain(ids[1]);
      expect(visible).toContain(marker);
      return reply({ ...read(ids[0]), workingDirectory: "." });
    }
    if (turn === 3) {
      expect(offer).toMatchObject({ indexedTools: { ids: expect.arrayContaining([ids[1]]) } });
      expect(schema).not.toContain(ids[1]);
      expect(visible).not.toContain(marker);
      return reply({ action: "search_tools", query: ids[1] });
    }
    expect(schema).toContain(ids[1]);
    expect(visible).toContain(marker);
    if (turn === 4) {
      expect(executed).toEqual([ids[0]]);
      return reply(read(ids[1]));
    }
    return reply({ action: "respond" });
  });
  await expect(runRequestRunner(fixture.request)).resolves.toMatchObject({ output: "Done." });
  expect(turn).toBe(5);
  expect(executed).toEqual(ids.slice(0, 2));
});
