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
  });
  expect(applyToolSearchResult(undefined, offer("new", 1), 1, "new", [execution("old4")])).toEqual(offer("new", 1));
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
  expect(matches[0]).toMatchObject({ capabilityId: "beta" });
  expect(matches[0]).not.toHaveProperty("earlierOffer");
  expect(matches[1]).toMatchObject({ capabilityId: "alpha", earlierOffer: true });
});

test("source keywords discover eligible readers and a description-only hit signals its limits", async () => {
  const local = { ...stableReadCapability, capabilityId: "search_records", runtimePathControlIds: ["path"], summary: "Check a directory." };
  const other = { ...stableReadCapability, capabilityId: "search_jobs", summary: "Find a pending job in inventory." };
  const metadata = [local, other].map(tool => ({
    operationId: tool.capabilityId, toolName: tool.capabilityId, effect: "read_only" as const, catalogGroups: ["read"], summary: tool.summary,
  }));
  const fixture = await createFullCatalogDecisionFixture([local, other], undefined, metadata);
  const message = (kind: string) => JSON.parse(fixture.input().messages.find(m => m.content.includes(kind))!.content);
  expect(message("runtime_discovery_sources_v1").sources).toContain("local files");
  await fixture.search("search local files");
  expect(fixture.input().capabilities).toEqual([local]);
  await fixture.search("inventory");
  expect(message("runtime_tool_search_results_v1").matchBasis).toBe("description_only");
  expect(fixture.input().capabilities).toEqual([other, local]);
  await fixture.search("search_jobs");
  expect(message("runtime_tool_search_results_v1")).not.toHaveProperty("matchBasis");
});
