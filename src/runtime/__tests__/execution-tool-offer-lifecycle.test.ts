import { expect, test } from "vitest";
import { applyToolSearchResult, parseCapabilityDiscovery } from "../orchestration/role-calls/capability-discovery.js";
import { decodeCapabilityScopeCommand } from "../orchestration/role-calls/capability-scope-command.js";
import { stableReadCapability } from "./support/stable-decision-fixture.js";
import { createFullCatalogDecisionFixture } from "./support/execution-full-catalog-fixture.js";

const offer = (key: string, count = 10) => ({
  query: key, capabilityIds: Array.from({ length: count }, (_, i) => key + i),
});
const execution = (capabilityId: string, callId = "root") => ({ capabilityId, callId });
const command = { authority: "active_role", type: "update_capability_scope", callId: "root",
  invocationAttempt: 3, mode: "discover", catalogGroupIds: ["read"] };

test("only previous offers can survive, preferring recent use on the same call", () => {
  const previous = applyToolSearchResult(offer("old"), offer("last"), 2, "root", []);
  const next = applyToolSearchResult(previous, offer("now"), 3, "root", [
    execution("old4"), execution("last9"), execution("old4"), execution("old5", "child"), execution("neverOffered"),
  ]);
  expect(next.capabilityIds).toEqual([...offer("now").capabilityIds, "old4", "last9", ...offer("last", 8).capabilityIds]);
  expect(parseCapabilityDiscovery(next, 3)).toEqual(next);
  expect(decodeCapabilityScopeCommand({ ...command, discovery: next }).ok).toBe(false);
  expect(applyToolSearchResult(next, offer("miss", 0), 4, "root", [])).toEqual({
    ...next, lastMiss: { query: "miss", activationCount: 4 },
    searchHistory: { attemptsThisRequest: 3, recent: [
      { query: "last", returned: 10, attempts: 1 }, { query: "now", returned: 10, attempts: 1 },
      { query: "miss", returned: 0, attempts: 1 },
    ] },
  });
  expect(applyToolSearchResult(undefined, offer("new", 1), 2, "new", [execution("old4")])).toEqual({
    ...offer("new", 1), searchHistory: { attemptsThisRequest: 1, recent: [{ query: "new", returned: 1, attempts: 1 }] },
  });
});

test("only committed lookups count, including misses, without unbounded growth or a hard stop", async () => {
  const tools = ["alpha", "beta"].map(capabilityId => ({ ...stableReadCapability, capabilityId }));
  const fixture = await createFullCatalogDecisionFixture(tools);
  const result = () => JSON.parse(fixture.input().messages.find(item =>
    item.content.includes('"kind":"runtime_tool_search_results_v1"'))!.content);
  expect(JSON.stringify(fixture.input().messages)).not.toContain("attemptsThisRequest");
  for (let i = 0; i < 60; i++) await fixture.search("alpha");
  const repeated = { attemptsThisRequest: 60, recent: [{ query: "alpha", returned: 1, attempts: 60 }] };
  expect(result().searchHistory).toEqual(repeated);
  await fixture.establishWorkingDirectory(".");
  expect(result().searchHistory).toEqual(repeated);
  await fixture.search("missing");
  await fixture.search("missing");
  expect(result().searchHistory).toEqual({ attemptsThisRequest: 62, recent: [
    ...repeated.recent, { query: "missing", returned: 0, attempts: 2 },
  ] });
  expect(fixture.input().capabilities).toEqual([tools[0]]);
  await fixture.search("other_unknown");
  await fixture.search("beta");
  expect(result().searchHistory).toEqual({ attemptsThisRequest: 64, recent: [
    { query: "missing", returned: 0, attempts: 2 }, { query: "other_unknown", returned: 0, attempts: 1 },
    { query: "beta", returned: 1, attempts: 1 },
  ] });
  expect(fixture.input().capabilities).toEqual([tools[1], tools[0]]);
  expect(fixture.request.workerCapabilities.provider.getAdapters).not.toHaveBeenCalled();
  const fresh = await createFullCatalogDecisionFixture(tools);
  const head = await fresh.search("missing");
  expect(head.state.calls[0]!.capabilityDiscovery?.searchHistory).toEqual({
    attemptsThisRequest: 1, recent: [{ query: "missing", returned: 0, attempts: 1 }],
  });
});

test("restore accepts bounded search history but live commands cannot supply it", () => {
  const entry = { query: "inspect", returned: 1, attempts: 2 };
  const searchHistory = { attemptsThisRequest: 2, recent: [entry] };
  const saved = { ...offer("inspect", 1), searchHistory };
  expect(parseCapabilityDiscovery(saved, 3)).toEqual(saved);
  expect(parseCapabilityDiscovery(saved, 2)).toBeUndefined();
  expect(decodeCapabilityScopeCommand({ ...command, discovery: saved }).ok).toBe(false);
  for (const invalid of [
    null, { ...searchHistory, attemptsThisRequest: 4 }, { ...searchHistory, recent: [] }, { ...searchHistory, recent: Array(1) },
    { ...searchHistory, recent: Array(4).fill(entry) }, { ...searchHistory, extra: "unexpected" },
    ...[{ query: "other" }, { returned: 0 }, { attempts: 1 }, { attempts: -1 }, { attempts: 2.1 },
      { query: " " }, { target: "private" }].map(change => ({ ...searchHistory, recent: [{ ...entry, ...change }] })),
  ]) expect(parseCapabilityDiscovery({ ...saved, searchHistory: invalid }, 3)).toBeUndefined();
});

test("stored offers keep both bounds and reject client-supplied retention state", () => {
  const pending = { ...offer("old"), selectionPending: true };
  expect(parseCapabilityDiscovery(pending)).toEqual(offer("old"));
  expect(decodeCapabilityScopeCommand({ ...command, discovery: pending }).ok).toBe(false);
  const restored = { ...offer("x", 11), latestMatchCount: 1 };
  expect(parseCapabilityDiscovery(restored)).toEqual(restored);
  expect(decodeCapabilityScopeCommand({ ...command, discovery: restored }).ok).toBe(false);
  for (const latestMatchCount of [0, 0.5, 11, 12, -1, null, "1"])
    expect(parseCapabilityDiscovery({ ...restored, latestMatchCount })).toBeUndefined();
  expect(parseCapabilityDiscovery({ ...offer("x", 12), latestMatchCount: 1 })).toBeUndefined();
  expect(parseCapabilityDiscovery({ ...offer("x", 21), latestMatchCount: 10 })).toBeUndefined();
});

test("actual read sources are hints only at entry, earlier matches are distinct from fresh hits", async () => {
  const capabilities = ["alpha", "beta"].map(capabilityId => ({ ...stableReadCapability, capabilityId }));
  const metadata = ["alpha", "beta", "hidden"].map(operationId => ({
    toolName: "collection_" + operationId, operationId, effect: "read_only" as const, catalogGroups: ["read"], summary: "",
  }));
  const fixture = await createFullCatalogDecisionFixture(capabilities, undefined, metadata);
  const initial = fixture.input();
  expect(initial.capabilities).toEqual([]);
  expect(JSON.stringify(initial.messages)).toContain("collection_alpha");
  expect(JSON.stringify(initial.messages)).not.toContain("collection_hidden");
  await fixture.search("alpha");
  await fixture.search("beta");
  const { messages } = fixture.input();
  expect(JSON.stringify(messages)).not.toContain("runtime_discovery_sources_v1");
  const { matches } = JSON.parse(messages.find(m => m.content.includes("runtime_tool_search_results_v1"))!.content);
  expect(matches).toHaveLength(2);
  expect(matches[0]).toEqual({ capabilityId: "beta", summary: stableReadCapability.summary });
  expect(matches[1]).toEqual({ capabilityId: "alpha", summary: stableReadCapability.summary, earlierOffer: true });
});

test("source keywords discover eligible readers and a description-only hit signals its limits", async () => {
  const local = { ...stableReadCapability, capabilityId: "search_records", runtimePathControlIds: ["path"], summary: "Check a directory." };
  const other = { ...stableReadCapability, capabilityId: "search_jobs", summary: "Find a pending job in inventory." };
  const metadata = [local, other].map(tool => ({
    ...(tool === local ? { pluginName: "archive" } : {}),
    operationId: tool.capabilityId, toolName: tool.capabilityId, effect: "read_only" as const, catalogGroups: ["read"], summary: tool.summary,
  }));
  const fixture = await createFullCatalogDecisionFixture([local, other], undefined, metadata);
  const message = (kind: string) => JSON.parse(fixture.input().messages.find(m => m.content.includes(kind))!.content);
  const index = message("runtime_discovery_sources_v1");
  expect(index.sources).toEqual(["archive", "search_jobs"]);
  expect(index).not.toHaveProperty("workspace");
  await fixture.search("local files");
  expect(fixture.input().capabilities).toEqual([]);
  await fixture.search("archive");
  expect(fixture.input().capabilities).toEqual([local]);
  await fixture.search("inventory");
  expect(message("runtime_tool_search_results_v1").matchBasis).toBe("description_only");
  expect(fixture.input().capabilities).toEqual([other, local]);
  await fixture.search("search_jobs");
  expect(message("runtime_tool_search_results_v1")).not.toHaveProperty("matchBasis");
});
