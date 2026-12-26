import { expect, test, vi } from "vitest";
import { schedulingToolContract } from "../capabilities/scheduling/tool-contract.js";
import { relatedToolReads } from "../capabilities/tool-availability.js";
import { TOOL_SEARCH_RESULT_LIMIT } from "../orchestration/capability-adapters/tool-search.js";
import { projectDecisionToolOffer } from "../steps/execution-agent/decision-tool-offer.js";
import { projectToolSearchResult, resolveToolSearch } from "../steps/execution-agent/tool-search.js";
import { projectWorkerCapabilitySelectionCatalog } from "../steps/worker-decision/capability-catalog.js";
import { createFullCatalogDecisionFixture, loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";
import { stableReadCapability, stableWriteCapability } from "./support/stable-decision-fixture.js";

const { descriptors, availableTools, searchTools } = loadFullExecutionCatalog();
const metadata = availableTools.filter(entry => entry.toolName === "schedules");
const ids = new Set(metadata.map(entry => entry.operationId));
const schedules = descriptors.filter(tool => ids.has(tool.capabilityId));

test("an operation keyword survives a broad search alongside its source and cadence", async () => {
  const fixture = await createFullCatalogDecisionFixture(descriptors, undefined, availableTools, { searchTools });
  await fixture.search("schedules delete daily reminder");
  const offered = fixture.input().capabilities.map(tool => tool.capabilityId);
  expect(offered).toHaveLength(TOOL_SEARCH_RESULT_LIMIT);
  expect(offered).toEqual(expect.arrayContaining(["cancel", "list", "create_daily", "update_daily"]));
  expect(offered.indexOf("cancel")).toBeLessThan(offered.indexOf("create_timer"));
});

test("a list lookup reveals the remaining schedule IDs without offering their controls", async () => {
  const fixture = await createFullCatalogDecisionFixture(descriptors, undefined, availableTools, { searchTools });
  const head = await fixture.search("list active reminders schedules");
  const input = fixture.input();
  const offered = input.capabilities.map(tool => tool.capabilityId);
  expect(offered).toHaveLength(TOOL_SEARCH_RESULT_LIMIT);
  expect(offered).toContain("list");
  expect(offered).not.toContain("cancel");
  expect(head.state.calls[0]!.capabilityDiscovery?.capabilityIds).toEqual(offered);
  expect(JSON.stringify(input.format.schema)).not.toContain('"cancel"');
  const message = input.messages.find(item => item.content.includes('"kind":"runtime_tool_search_results_v1"'));
  const { matches, additionalMatches } = JSON.parse(message!.content);
  expect(matches.map((item: { capabilityId: string }) => item.capabilityId)).toEqual(offered);
  expect(additionalMatches.ids).toEqual(expect.arrayContaining([...ids].filter(id => !offered.includes(id))));
  expect(additionalMatches.count).toBeGreaterThanOrEqual(ids.size - offered.length);
  await fixture.search("cancel");
  const next = fixture.input();
  expect(next.capabilities.slice(0, 2).map(tool => tool.capabilityId)).toEqual(["cancel", "list"]);
  expect(JSON.stringify(next.messages)).not.toContain("additionalMatches");
  expect(fixture.request.workerCapabilities.provider.getAdapters).not.toHaveBeenCalled();
});

test("exact schedule searches offer lookup only for actions requiring a target", async () => {
  const { request } = await createFullCatalogDecisionFixture(descriptors, undefined, availableTools);
  for (const { operationId, input } of schedulingToolContract.operations) {
    const result = resolveToolSearch(request, { action: "search_tools", query: operationId });
    const expected = input.required.includes("jobId") ? [operationId, "list"] : [operationId];
    expect(result.discovery.capabilityIds, operationId).toEqual(expected);
  }
  expect(resolveToolSearch(request, { action: "search_tools", query: "search_local_files" }).discovery.capabilityIds)
    .toEqual(["search_local_files"]);
  const unrelated = resolveToolSearch(request, { action: "search_tools", query: "find table" });
  expect(unrelated.discovery.capabilityIds.filter(id => ids.has(id))).toEqual([]);
});

test("schedule creation can still offer every cadence without a lookup", async () => {
  const { request } = await createFullCatalogDecisionFixture(schedules, undefined, metadata);
  const result = resolveToolSearch(request, { action: "search_tools", query: "create reminder" });
  expect(result.discovery.capabilityIds.sort()).toEqual([...ids].filter(id => id.startsWith("create_")).sort());
});

test.each(["pause", "resume", "cancel"])("%s reminder offers one lookup without running it", async action => {
  const fixture = await createFullCatalogDecisionFixture(descriptors, undefined, availableTools);
  await fixture.search(`${action} passport reminder`);
  const offered = fixture.input().capabilities;
  const target = offered.find(tool => tool.capabilityId === action);
  expect(target?.controlDocumentation?.jobId?.description).toMatch(/exact id.*never guess/i);
  expect(offered.filter(tool => tool.capabilityId === "list")).toHaveLength(1);
  expect(offered.find(tool => tool.capabilityId === "list")?.summary).toMatch(/unclear.*ask.*only one/i);
});

test("EA and assigned SUPER workers see the same ambiguity and unconfirmed creation guidance", async () => {
  const fixture = await createFullCatalogDecisionFixture(descriptors, undefined, availableTools);
  await fixture.search("cancel");
  const { promptPayload } = projectWorkerCapabilitySelectionCatalog(schedules);
  for (const tool of fixture.input().capabilities) {
    expect(JSON.stringify(promptPayload)).toContain(tool.summary);
  }
  const cancel = fixture.input().capabilities.find(tool => tool.capabilityId === "cancel");
  expect(cancel?.summary).toMatch(/unconfirmed.*ask.*never substitute/i);
  expect(JSON.stringify(promptPayload)).toMatch(/recheck after access changes/i);
});

test("no companion crosses an excluded operation, a plugin boundary or a different owner", async () => {
  const controls = metadata.filter(tool => tool.operationId !== "list");
  const list = metadata.find(tool => tool.operationId === "list")!;
  expect(relatedToolReads(controls).size).toBe(0);
  expect(relatedToolReads([...controls, { ...list, effect: "mutating" }]).size).toBe(0);
  expect(relatedToolReads([...controls, { ...list, pluginName: "external" }]).size).toBe(0);
  expect(relatedToolReads([...controls, { ...list, toolName: "other" }]).size).toBe(0);
  expect(relatedToolReads([...controls.map(tool => ({ ...tool, pluginName: "external" })), list]).size).toBe(0);
  const eligible = schedules.filter(tool => tool.capabilityId !== "list");
  const { request } = await createFullCatalogDecisionFixture(eligible, undefined, metadata);
  const result = resolveToolSearch(request, { action: "search_tools", query: "pause" });
  expect(result.discovery.capabilityIds).toEqual(["pause"]);
});

test("a full mixed search preserves the first match and both native and request-local pairs once", async () => {
  const search = { operationId: "write_items", relatedRead: "read_items", selectTarget: vi.fn() };
  const matched = Array.from({ length: TOOL_SEARCH_RESULT_LIMIT - 2 }, (_, i) => ({
    ...stableReadCapability, capabilityId: `sample_${i}`, summary: "Sample.",
  }));
  const catalog = [
    ...matched,
    { ...schedules.find(tool => tool.capabilityId === "pause")!, summary: "Sample." },
    { ...stableWriteCapability, capabilityId: search.operationId, summary: "Sample." },
    schedules.find(tool => tool.capabilityId === "list")!,
    { ...stableReadCapability, capabilityId: search.relatedRead, summary: "Lookup." },
  ];
  const fixture = await createFullCatalogDecisionFixture(catalog, undefined, metadata);
  const { request } = fixture;
  const result = resolveToolSearch(request, { action: "search_tools", query: "sample", target: "items" },
    undefined, search);
  const found = result.discovery.capabilityIds;
  expect(found).toHaveLength(TOOL_SEARCH_RESULT_LIMIT);
  expect(new Set(found).size).toBe(found.length);
  expect(found[0]).toBe("sample_0");
  expect(found).toEqual(expect.arrayContaining(["pause", "list", search.operationId, search.relatedRead]));
  expect(search.selectTarget).toHaveBeenCalledExactlyOnceWith("items");
  const head = await fixture.search("sample");
  const call = { ...head.state.calls[0]!, capabilityDiscovery: result.discovery };
  const message = projectToolSearchResult(request, call, {
    searchCatalog: catalog, capabilities: catalog.filter(tool => found.includes(tool.capabilityId)),
  });
  expect(JSON.parse(message!.content).additionalMatches).toMatchObject({ count: 2, ids: ["sample_6", "sample_7"] });
  expect(search.selectTarget).toHaveBeenCalledTimes(1);
});

test("under 32K pressure an active schedule change keeps lookup live without reopening idle reads", () => {
  const capabilities = schedules.filter(tool => ["pause", "list", "get"].includes(tool.capabilityId));
  const capabilityIds = capabilities.map(tool => tool.capabilityId);
  const scope = {
    capabilities, authorizedCapabilities: capabilities, searchCatalog: schedules,
    remainingExecutions: 10, allowToolSearch: true,
  };
  const offer = projectDecisionToolOffer(scope, {
    metadata, budget: { contextWindowTokens: 32_000 },
    call: { callId: "root", activationCount: 3, capabilityDiscovery: { query: "schedules", capabilityIds } },
    executions: [{ callId: "root", invocationAttempt: 2, capabilityId: "pause", status: "settled" }],
    guidance: [{ capabilityId: "get", guidance: "Idle guidance. ".repeat(1000) }],
  });
  expect(offer.indexedToolIds).toEqual(["get"]);
  expect(offer.capabilities.map(tool => tool.capabilityId).sort()).toEqual(["list", "pause"]);
  expect(offer.authorizedCapabilities).toBe(capabilities);
});
