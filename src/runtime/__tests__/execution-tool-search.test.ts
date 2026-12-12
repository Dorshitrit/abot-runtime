import { expect, test } from "vitest";
import { findToolMatches, TOOL_QUERY_MAX_LENGTH, TOOL_SEARCH_RESULT_LIMIT } from "../orchestration/capability-adapters/tool-search.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { projectStableExecutionDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { createExecutionAgentDecisionFormat } from "../steps/execution-agent/format.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { stableReadCapability } from "./support/stable-decision-fixture.js";
import { createFullCatalogDecisionFixture } from "./support/execution-full-catalog-fixture.js";
import { decodeCapabilityScopeCommand } from "../orchestration/role-calls/capability-scope-command.js";
import { parseCapabilityDiscovery } from "../orchestration/role-calls/capability-discovery.js";

const catalog = Array.from({ length: 12 }, (_, i) => ({
  ...stableReadCapability, capabilityId: `fixture_read_${i}`, summary: `Inspect item ${i}`,
}));

test("ranks only eligible tools, with exact IDs, registry metadata and bounded results", () => {
  const entry = { operationId: "fixture_read_7", toolName: "microscope", pluginName: "optics",
    pluginDescription: "Optical imaging adapter", summary: "Examine a sample", catalogGroups: ["read"], effect: "read_only" as const };
  for (const query of ["microscope", "Optics", "imaging", "sample"])
    expect(findToolMatches(catalog, query, [entry])).toEqual([catalog[7]]);
  expect(findToolMatches(catalog.slice(0, 7), "imaging", [entry])).toEqual([]);
  expect(findToolMatches(catalog, "FIXTURE_READ_7")).toEqual([catalog[7]]);
  expect(findToolMatches(catalog, "inspect")).toEqual(catalog.slice(0, TOOL_SEARCH_RESULT_LIMIT));
  expect(findToolMatches(catalog, "unknown")).toEqual([]);
});

test("a combined search offers the requested actions even when one verb dominates the lexical results", () => {
  const readers = ["snapshot", "skill", "draft", "thread", "resource", "text"].map(name => ({
    ...stableReadCapability, capabilityId: `read_${name}`,
    summary: name === "text" ? "Read a file." : `Read a ${name} from the workspace.`,
  }));
  const writer = { ...stableReadCapability, capabilityId: "create_text", summary: "Create a file.", catalogGroups: ["write"] };
  const all = [...readers, writer];
  const matches = findToolMatches(all, "read file write file workspace");
  expect(matches).toHaveLength(all.length);
  expect(matches.slice(0, 3)).toEqual(expect.arrayContaining([readers[5], writer]));
  expect(findToolMatches(all, "read")).toEqual(readers);
});

test("applies catalog priorities to matches before the cutoff and preserves relevance on ties", () => {
  const metadata = (index: number, priority: number) => ({
    operationId: catalog[index]!.capabilityId, toolName: "fixture", summary: catalog[index]!.summary,
    catalogGroups: ["read"], effect: "read_only" as const, priority,
  });
  const priorities = [metadata(11, 1), metadata(10, 2), metadata(2, 1), metadata(0, -1), metadata(1, 0)];
  expect(findToolMatches(catalog, "inspect", priorities)).toEqual([
    catalog[10], catalog[2], catalog[11], catalog[1], ...catalog.slice(3, 9),
  ]);
  expect(findToolMatches(catalog, "fixture_read_0", priorities)).toEqual([catalog[0]]);
  expect(findToolMatches(catalog, "7", priorities)).toEqual([catalog[7]]);
  expect(findToolMatches(catalog, "item 11", priorities)[1]).toBe(catalog[11]);
  expect(findToolMatches(catalog, "unknown", priorities)).toEqual([]);
  expect(findToolMatches(catalog.slice(0, 2), "inspect", priorities)).toEqual([catalog[1], catalog[0]]);
});

test("keeps the strongest overall match and resolves subjects for different actions", () => {
  const tools = [
    ["fetch_brief", "Read the daily tech news brief."], ["search_mail", "Search email messages."],
    ["read_thread", "Read an email thread."], ["list_calendars", "List calendars."],
    ["list_drafts", "List saved automation drafts."], ["read_draft", "Read a saved automation draft."],
  ].map(([capabilityId, summary]) => ({ ...stableReadCapability, capabilityId: capabilityId!, summary: summary! }));
  const matches = findToolMatches(tools, "search mail and read the daily tech news brief");
  expect(matches[0]).toBe(tools[0]);
  expect(matches).toContain(tools[1]);
  expect(findToolMatches(tools, "read a saved automation draft and list calendars").slice(0, 3))
    .toEqual(expect.arrayContaining([tools[3], tools[5]]));
});

test("previous ten-tool selections remain readable and new commands accept at most ten", () => {
  const capabilityIds = Array.from({ length: 10 }, (_, i) => `observe_${i}`);
  const discovery = { query: "observe", capabilityIds };
  expect(parseCapabilityDiscovery(discovery)).toEqual(discovery);
  expect(parseCapabilityDiscovery({ ...discovery, capabilityIds: [...capabilityIds, "extra"] })).toBeUndefined();
  const command = { authority: "active_role", type: "update_capability_scope", callId: "call-1",
    invocationAttempt: 1, mode: "discover", catalogGroupIds: ["read"], discovery };
  expect(decodeCapabilityScopeCommand(command).ok).toBe(true);
  const storedMiss = { ...discovery, lastMiss: { query: "missing", activationCount: 2 } };
  expect(parseCapabilityDiscovery(storedMiss, 2)).toEqual(storedMiss);
  expect(parseCapabilityDiscovery(storedMiss, 1)).toBeUndefined();
  expect(decodeCapabilityScopeCommand({ ...command, discovery: storedMiss }).ok).toBe(false);
  expect(decodeCapabilityScopeCommand({ ...command, discovery: { ...discovery, capabilityIds: [...capabilityIds, "extra"] } }).ok)
    .toBe(false);
});

test("a nonempty search replaces the offer and a miss preserves its tools and pending selection", async () => {
  const fixture = await createFullCatalogDecisionFixture(catalog);
  expect(fixture.input().capabilities).toEqual([]);
  await fixture.search("unknown");
  expect(fixture.input().capabilities).toEqual([]);
  expect(fixture.input().contract.allowToolSearch).toBe(true);
  await fixture.search("inspect");
  await fixture.search("unknown");
  expect(fixture.input().capabilities).toEqual(findToolMatches(catalog, "inspect"));
  expect(fixture.input().contract.selectToolsToKeep).toBe(true);
  await fixture.retain(["fixture_read_1"]);
  await fixture.search("another_miss");
  expect(fixture.input().capabilities).toEqual([catalog[1]]);
  expect(fixture.input().contract.selectToolsToKeep).toBe(false);
  await fixture.search("fixture_read_7");
  expect(fixture.input().capabilities).toEqual([catalog[7]]);
  expect(JSON.stringify(fixture.input().messages)).not.toContain("another_miss");
});

test("an empty effective registry offers neither search nor invocation", async () => {
  const fixture = await createFullCatalogDecisionFixture([]);
  const input = fixture.input();
  expect(input.contract.allowToolSearch).toBe(false);
  expect(input.capabilities).toEqual([]);
  expect(JSON.stringify(input.format.schema)).not.toContain('"search_tools"');
  expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision: { action: "search_tools", query: "read" } }), input.contract))
    .toMatchObject({ ok: false, issues: expect.arrayContaining([expect.objectContaining({ code: "execution_agent_tool_search_unavailable" })]) });
});

test("both wire formats and the live parser enforce the search contract", () => {
  const contract = { allowToolSearch: true };
  expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision: { action: "search_tools", query: "read" } }), {}))
    .toMatchObject({ ok: false, issues: [{ code: "execution_agent_tool_search_unavailable" }] });
  const formats = [createExecutionAgentDecisionFormat(contract), projectStableExecutionDecisionFormat(contract, [])];
  for (const decision of [
    { action: "search_tools", query: "read" }, { action: "search_tools", query: "" },
    { action: "search_tools", query: "x".repeat(TOOL_QUERY_MAX_LENGTH + 1) },
    { action: "search_tools", query: "read", catalogGroupIds: ["read"] },
    { action: "open_capability_scope", catalogGroupIds: ["read"] },
    { action: "extend_capability_scope", catalogGroupIds: ["read"] },
    { action: "load_capabilities", capabilityIds: ["read_file"] },
  ]) {
    const expected = decision.query === "read" && !("catalogGroupIds" in decision);
    for (const format of formats)
      expect(validateJsonSchemaValue(format.schema, { decision }) === undefined).toBe(expected);
    expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), contract).ok).toBe(expected);
  }
});

test.each(["invoke_capability", "invoke_capabilities"])("retention accompanies %s only on the first tool use", action => {
  const capabilities = catalog.slice(0, 3);
  const ids = capabilities.map(tool => tool.capabilityId);
  const contract = { capabilities, maxBatchCapabilityExecutions: 2, selectToolsToKeep: true };
  const invocation = { capabilityId: ids[0], selectionControls: { path: "note.txt" } };
  const selection = action === "invoke_capability" ? { action, ...invocation }
    : { action, invocations: [invocation, { ...invocation, capabilityId: ids[1] }] };
  for (const keepToolIds of [[], [ids[2]], ids, ["unoffered"]]) {
    const decision = { ...selection, keepToolIds };
    const valid = !keepToolIds.includes("unoffered");
    const parsed = parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), contract);
    expect(parsed.ok).toBe(valid);
    if (parsed.ok) expect(parsed.decision).toMatchObject({ keepToolIds });
    for (const format of [createExecutionAgentDecisionFormat(contract), projectStableExecutionDecisionFormat(contract, capabilities)])
      expect(validateJsonSchemaValue(format.schema, { decision }) === undefined).toBe(valid);
  }
  expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision: selection }), contract))
    .toMatchObject({ ok: true, decision: { keepToolIds: [] } });
  expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision: { ...selection, keepToolIds: [ids[1], ids[1]] } }), contract).ok)
    .toBe(false);
  expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision: { ...selection, keepToolIds: [] } }),
    { ...contract, selectToolsToKeep: false }).ok).toBe(false);
});

test("the stored offer can only shrink once, until a new search replaces it", async () => {
  const f = await createFullCatalogDecisionFixture(catalog);
  await f.search("inspect");
  await expect(f.retain(["unoffered"])).rejects.toThrow();
  expect(f.input().capabilities).toHaveLength(10);
  const ids = ["fixture_read_1", "fixture_read_4"];
  await f.retain(ids);
  expect(f.input().capabilities.map(tool => tool.capabilityId)).toEqual(ids);
  await expect(f.retain(["fixture_read_7"])).rejects.toThrow();
  expect(f.input().capabilities.map(tool => tool.capabilityId)).toEqual(ids);
  await f.search("fixture_read_7");
  expect(f.input().capabilities).toEqual([catalog[7]]);
});

test("invocable helpers and unavailable search hits cannot be kept in either wire format", () => {
  const capabilities = catalog.slice(0, 2);
  const [ranked, helper] = capabilities.map(tool => tool.capabilityId);
  const contract = { capabilities, selectToolsToKeep: true, retainableToolIds: [ranked!, "missing_hit"] };
  const formats = [createExecutionAgentDecisionFormat(contract), projectStableExecutionDecisionFormat(contract, capabilities)];
  for (const [keepToolIds, valid] of [[[], true], [[ranked], true], [[helper], false], [["missing_hit"], false]] as const) {
    const decision = { action: "invoke_capability", capabilityId: helper, selectionControls: { path: "note.txt" }, keepToolIds };
    expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), contract).ok).toBe(valid);
    for (const format of formats) expect(validateJsonSchemaValue(format.schema, { decision }) === undefined).toBe(valid);
  }
});

test("retaining an empty subset clears the pending offer until a new search", async () => {
  const f = await createFullCatalogDecisionFixture(catalog);
  await f.search("inspect");
  await f.retain([]);
  expect(f.input().capabilities).toEqual([]);
  await expect(f.retain(["fixture_read_1"])).rejects.toThrow();
  await f.search("fixture_read_1");
  expect(f.input().capabilities).toEqual([catalog[1]]);
});

test("Code Mode entry selects a nonempty exact subset on both model wires", () => {
  const offered = ["library.search", "museum.fetch"];
  const contract = { codeModeEntryOperationIds: offered, allowUserInteraction: true,
    workPlan: { sources: [{ sourceResultRef: "plan", itemIds: ["item_1"] }] } };
  const stable = projectStableExecutionDecisionFormat(contract, []);
  const formats = [createExecutionAgentDecisionFormat(contract), stable];
  const entry = { action: "enter_code_mode", operationIds: [offered[0]] };
  for (const { decision, valid } of [
    { decision: entry, valid: true },
    { decision: { ...entry, operationIds: [...offered].reverse() }, valid: true },
    ...[[], ["not_offered"], [null], [" library.search"], [...offered, offered[0]]].map(operationIds => ({
      decision: { ...entry, operationIds }, valid: false,
    })),
    { decision: { ...entry, interaction: null }, valid: false },
    { decision: { ...entry, workPlan: { mode: "adopt", sourceResultRef: "plan" } }, valid: false },
    { decision: { ...entry, script: "unexpected" }, valid: false },
  ]) {
    const text = JSON.stringify({ decision });
    expect(parseExecutionAgentDecisionOutput(text, contract).ok).toBe(valid);
    expect(parseStableExecutionAgentDecisionOutput(text, contract, stable).ok).toBe(valid);
    for (const format of formats) expect(validateJsonSchemaValue(format.schema, { decision }) === undefined).toBe(valid);
  }
  // Provider grammars differ on uniqueness; both live parsers enforce it.
  const repeated = JSON.stringify({ decision: { ...entry, operationIds: [offered[0], offered[0]] } });
  expect(parseExecutionAgentDecisionOutput(repeated, contract).ok).toBe(false);
  expect(parseStableExecutionAgentDecisionOutput(repeated, contract, stable).ok).toBe(false);
});

test("entry is absent before discovery and while the selected script is being authored", () => {
  const entry = { action: "enter_code_mode", operationIds: ["library.search"] };
  for (const contract of [{}, { codeModeEntryOperationIds: [] }, {
    codeModeOperationIds: ["library.search"], codeModeEntryOperationIds: ["library.search"],
  }]) {
    const stable = projectStableExecutionDecisionFormat(contract, []);
    for (const format of [createExecutionAgentDecisionFormat(contract), stable])
      expect(JSON.stringify(format.schema)).not.toContain("enter_code_mode");
    for (const decision of [entry, { action: "invalid_action" }]) {
      const text = JSON.stringify({ decision });
      for (const parsed of [parseExecutionAgentDecisionOutput(text, contract),
        parseStableExecutionAgentDecisionOutput(text, contract, stable)]) {
        expect(parsed).toMatchObject({ ok: false, issues: [{ code: "execution_agent_action_invalid" }] });
        expect(JSON.stringify(parsed)).not.toMatch(/code[ _]mode/iu);
      }
    }
  }
});

test("script authoring can retain selected ranked reads when only the wrapper is executable", () => {
  const wrapper = { ...stableReadCapability, capabilityId: "run_code_mode" };
  const contract = { capabilities: [wrapper], selectToolsToKeep: true,
    retainableToolIds: ["selected_read", "unselected_read"], codeModeOperationIds: ["selected_read", "unranked_read"] };
  const formats = [createExecutionAgentDecisionFormat(contract), projectStableExecutionDecisionFormat(contract, [wrapper])];
  for (const id of ["selected_read", "unselected_read", "unranked_read", wrapper.capabilityId]) {
    const decision = { action: "invoke_capability", capabilityId: wrapper.capabilityId,
      selectionControls: { path: "note.txt" }, keepToolIds: [id] };
    const valid = id === "selected_read";
    expect(parseExecutionAgentDecisionOutput(JSON.stringify({ decision }), contract).ok).toBe(valid);
    for (const format of formats) expect(validateJsonSchemaValue(format.schema, { decision }) === undefined).toBe(valid);
  }
});
