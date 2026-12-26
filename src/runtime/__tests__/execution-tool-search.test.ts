import { expect, test } from "vitest";
import { findToolMatches, TOOL_QUERY_MAX_LENGTH, TOOL_SEARCH_RESULT_LIMIT } from "../orchestration/capability-adapters/tool-search.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { projectStableExecutionDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { createExecutionAgentDecisionFormat } from "../steps/execution-agent/format.js";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { stableReadCapability } from "./support/stable-decision-fixture.js";
import { createFullCatalogDecisionFixture, loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";
import { decodeCapabilityScopeCommand } from "../orchestration/role-calls/capability-scope-command.js";
import { parseCapabilityDiscovery } from "../orchestration/role-calls/capability-discovery.js";
import { projectToolSearchResult } from "../steps/execution-agent/tool-search.js";

const catalog = Array.from({ length: 12 }, (_, i) => ({
  ...stableReadCapability, capabilityId: `fixture_read_${i}`, summary: `Inspect item ${i}`,
}));

test("an operation alias cannot narrow a search to one source", () => {
  const history = { ...stableReadCapability, capabilityId: "search_sessions", summary: "Search chats." };
  const mail = { ...stableReadCapability, capabilityId: "search_mail", summary: "Search email." };
  const entry = { operationId: history.capabilityId, toolName: "history", operationSearchTerms: "previous",
    summary: history.summary, catalogGroups: ["read"], effect: "read_only" as const };
  expect(findToolMatches([history, mail], "search previous email", [entry]))
    .toEqual(expect.arrayContaining([history, mail]));
});

test("the preview excludes unavailable operations and separates compacted controls", async () => {
  const fixture = await createFullCatalogDecisionFixture(catalog);
  const head = await fixture.search("inspect");
  const message = projectToolSearchResult(fixture.request, head.state.calls[0]!, {
    searchCatalog: catalog, capabilities: catalog.slice(0, 9), indexedToolIds: ["fixture_read_9"],
  }, ["fixture_read_10"]);
  const result = JSON.parse(message!.content);
  expect(result.indexedTools.ids).toEqual(["fixture_read_9"]);
  expect(result.additionalMatches).toMatchObject({ count: 1, ids: ["fixture_read_11"] });
  expect(message!.content).not.toContain("fixture_read_10");
});

test("extra matches exclude earlier offers, stale entries and a subsequent miss", async () => {
  const tools = [...catalog];
  const fixture = await createFullCatalogDecisionFixture(tools);
  const result = () => JSON.parse(fixture.input().messages.find(message =>
    message.content.includes('"kind":"runtime_tool_search_results_v1"'))!.content);
  await fixture.search("fixture_read_11");
  await fixture.search("inspect");
  expect(result().additionalMatches).toMatchObject({ count: 1, ids: ["fixture_read_10"] });
  tools.splice(10, 1);
  expect(result()).not.toHaveProperty("additionalMatches");
  tools.push(catalog[10]!);
  await fixture.search("not_in_catalog");
  expect(result().latestSearch.outcome).toBe("no_matches");
  expect(result()).not.toHaveProperty("additionalMatches");
});

test("an oversized result keeps an accurate count and bounds the ID preview", async () => {
  const tools = Array.from({ length: 130 }, (_, i) => ({
    ...stableReadCapability, capabilityId: `inspect_${"a".repeat(115)}_${i}`, summary: "Inspect sample",
  }));
  const fixture = await createFullCatalogDecisionFixture(tools);
  await fixture.search("sample");
  const input = fixture.input();
  const result = input.messages.find(message => message.content.includes('"kind":"runtime_tool_search_results_v1"'));
  const { additionalMatches } = JSON.parse(result!.content);
  expect(additionalMatches.count).toBe(130 - TOOL_SEARCH_RESULT_LIMIT);
  expect(additionalMatches.ids[0]).toBe(tools[TOOL_SEARCH_RESULT_LIMIT]!.capabilityId);
  expect(JSON.stringify(additionalMatches.ids).length).toBeLessThanOrEqual(1024);
  expect(additionalMatches.truncated).toBe(true);
  expect(input.capabilities).toHaveLength(TOOL_SEARCH_RESULT_LIMIT);
});

test("a miss reports only the eligible catalog and three lookups do not block an independent fourth search", async () => {
  const fixture = await createFullCatalogDecisionFixture(catalog);
  for (const query of ["absent_one", "absent_two", "absent_three"]) {
    await fixture.search(query);
    const messages = JSON.stringify(fixture.input().messages);
    expect(messages).toContain("1 category, 12 tools");
    expect(messages).not.toContain("fixture_read_11");
  }
  await fixture.search("fixture_read_11");
  expect(fixture.input().capabilities).toEqual([catalog[11]]);
  expect(JSON.stringify(fixture.input().messages)).toContain("1 category, 12 tools");
});

test("EA searches owner keywords without exposing them in offers or introducing unregistered tools", async () => {
  const { descriptors, availableTools, searchTools } = loadFullExecutionCatalog();
  for (const [query, id] of [
    ["reminders", "list"], ["show alarms", "list"], ["suspend recurring", "pause"],
    ["grep", "search_local_files"], ["locate documents", "search_local_files"],
  ]) {
    const fixture = await createFullCatalogDecisionFixture(descriptors, undefined, availableTools, { searchTools });
    await fixture.search(query);
    const offered = fixture.input().capabilities.find(item => item.capabilityId === id);
    expect(offered, query).toBeDefined();
    expect(offered?.summary).toBe(descriptors.find(item => item.capabilityId === id)?.summary);
  }
  const restricted = await createFullCatalogDecisionFixture(catalog.slice(0, 1), undefined, availableTools, { searchTools });
  await restricted.search("reminders");
  expect(restricted.input().capabilities).toEqual([]);
  expect(JSON.stringify(restricted.input().messages)).toContain("1 category, 1 tool.");
});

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

test("a live discovery accepts up to ten distinct hits and rejects a retention command", () => {
  const capabilityIds = Array.from({ length: 10 }, (_, i) => `observe_${i}`);
  const discovery = { query: "observe", capabilityIds };
  expect(parseCapabilityDiscovery(discovery)).toEqual(discovery);
  const command = { authority: "active_role", type: "update_capability_scope", callId: "call-1",
    invocationAttempt: 1, mode: "discover", catalogGroupIds: ["read"], discovery };
  expect(decodeCapabilityScopeCommand(command).ok).toBe(true);
  expect(decodeCapabilityScopeCommand({ ...command, mode: "retain", catalogGroupIds: [] }).ok).toBe(false);
  expect(decodeCapabilityScopeCommand({ ...command, discovery: { ...discovery, capabilityIds: ["a", "a"] } }).ok).toBe(false);
  const storedMiss = { ...discovery, lastMiss: { query: "missing", activationCount: 2 } };
  expect(parseCapabilityDiscovery(storedMiss, 2)).toEqual(storedMiss);
  expect(parseCapabilityDiscovery(storedMiss, 1)).toBeUndefined();
  expect(decodeCapabilityScopeCommand({ ...command, discovery: storedMiss }).ok).toBe(false);
  expect(decodeCapabilityScopeCommand({ ...command, discovery: { ...discovery, capabilityIds: [...capabilityIds, "extra"] } }).ok)
    .toBe(false);
});

test("a repeated hit moves to the front once and a miss preserves the combined offer", async () => {
  const fixture = await createFullCatalogDecisionFixture(catalog);
  expect(fixture.input().capabilities).toEqual([]);
  await fixture.search("unknown");
  expect(fixture.input().capabilities).toEqual([]);
  expect(fixture.input().contract.allowToolSearch).toBe(true);
  await fixture.search("inspect");
  const first = catalog.slice(0, 10);
  expect(fixture.input().capabilities).toEqual(first);
  await fixture.search("fixture_read_7");
  const combined = fixture.input().capabilities;
  expect(combined[0]).toEqual(catalog[7]);
  expect(combined).toHaveLength(first.length);
  expect(combined).toEqual(expect.arrayContaining(first));
  await fixture.search("another_miss");
  expect(fixture.input().capabilities).toEqual(combined);
  expect(JSON.stringify(fixture.input().messages)).toContain("another_miss");
  await fixture.search("fixture_read_7");
  expect(fixture.input().capabilities).toEqual(combined);
  const message = fixture.input().messages.find(item => item.content.includes('"kind":"runtime_tool_search_results_v1"'));
  const result = JSON.parse(message!.content);
  expect(result).not.toHaveProperty("latestSearch");
  expect(result.searchHistory.recent).toContainEqual({ query: "another_miss", returned: 0, attempts: 1 });
  expect(result.query).toBe("fixture_read_7");
});

test("each search offers up to ten current hits before at most ten other tools across groups", async () => {
  const second = catalog.map((tool, index) => ({
    ...tool, capabilityId: `lookup_record_${index}`, summary: "Lookup a record.", catalogGroups: ["records"],
  }));
  const fixture = await createFullCatalogDecisionFixture([...catalog, ...second]);
  await fixture.search("inspect");
  await fixture.search("lookup");
  const combined = fixture.input().capabilities;
  expect(combined).toHaveLength(20);
  expect(combined.slice(0, 10)).toEqual(second.slice(0, 10));
  expect(combined.slice(10)).toEqual(expect.arrayContaining(catalog.slice(0, 10)));
  await fixture.search("missing");
  expect(fixture.input().capabilities).toEqual(combined);
  await fixture.search("fixture_read_11");
  const narrowed = fixture.input().capabilities;
  expect(narrowed[0]).toEqual(catalog[11]);
  expect(narrowed).toHaveLength(11);
  expect(new Set(narrowed.map(tool => tool.capabilityId)).size).toBe(11);
  expect(combined).toEqual(expect.arrayContaining(narrowed.slice(1)));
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
  const stable = projectStableExecutionDecisionFormat(contract, []);
  const formats = [createExecutionAgentDecisionFormat(contract), stable];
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
    expect(parseStableExecutionAgentDecisionOutput(JSON.stringify({ decision }), contract, stable).ok).toBe(expected);
  }
});

test.each(["invoke_capability", "invoke_capabilities"])("%s accepts earlier hits and rejects unoffered tools and legacy fields", async action => {
  const fixture = await createFullCatalogDecisionFixture(catalog);
  await fixture.search("fixture_read_1");
  await fixture.search("fixture_read_7");
  const { capabilities } = fixture.input();
  expect(capabilities).toEqual([catalog[7], catalog[1]]);
  const contract = { capabilities, maxBatchCapabilityExecutions: 2 };
  const stable = projectStableExecutionDecisionFormat(contract, capabilities);
  const formats = [createExecutionAgentDecisionFormat(contract), stable];
  const invoke = (capabilityId: string) => ({ capabilityId, selectionControls: { path: "note.txt" } });
  const selection = (id: string) => action === "invoke_capability" ? { action, ...invoke(id) }
    : { action, invocations: [invoke("fixture_read_7"), invoke(id)] };
  const valid = selection("fixture_read_1");
  const invalid = [
    selection("fixture_read_2"), selection("unknown"),
    { ...valid, keepToolIds: [] }, { ...valid, keepToolIds: ["fixture_read_7"] },
    { ...valid, retainableToolIds: ["fixture_read_1"] }, { ...valid, selectToolsToKeep: true },
  ];
  for (const decision of [valid, ...invalid]) {
    const text = JSON.stringify({ decision });
    const parsed = parseExecutionAgentDecisionOutput(text, contract);
    expect(parsed.ok).toBe(decision === valid);
    if (parsed.ok) expect(parsed.decision).not.toHaveProperty("keepToolIds");
    expect(parseStableExecutionAgentDecisionOutput(text, contract, stable).ok).toBe(decision === valid);
    for (const format of formats)
      expect(validateJsonSchemaValue(format.schema, { decision }) === undefined).toBe(decision === valid);
  }
  expect(fixture.request.workerCapabilities.provider.getAdapters).not.toHaveBeenCalled();
});

test("retired script actions never return through either decision wire", () => {
  const capabilities = [stableReadCapability];
  const contract = { capabilities, allowToolSearch: true };
  const stable = projectStableExecutionDecisionFormat(contract, capabilities);
  const formats = [createExecutionAgentDecisionFormat(contract), stable];
  for (const format of formats) expect(JSON.stringify(format.schema)).not.toContain("code_mode");
  for (const decision of [
    { action: "enter_code_mode", operationIds: ["read_file"] },
    { action: "invoke_capability", capabilityId: "run_code_mode", selectionControls: { script: "return 1" } },
  ]) {
    const text = JSON.stringify({ decision });
    expect(parseExecutionAgentDecisionOutput(text, contract).ok).toBe(false);
    expect(parseStableExecutionAgentDecisionOutput(text, contract, stable).ok).toBe(false);
    for (const format of formats) expect(validateJsonSchemaValue(format.schema, { decision })).toBeDefined();
  }
});

test("a saved search cannot restore an operation that is no longer in the catalog", async () => {
  const tools = [stableReadCapability, { ...stableReadCapability, capabilityId: "run_code_mode" }];
  const fixture = await createFullCatalogDecisionFixture(tools);
  await fixture.search("run_code_mode");
  await fixture.search("read_file");
  expect(fixture.input().capabilities.map(tool => tool.capabilityId)).toContain("run_code_mode");
  tools.pop();
  expect(fixture.input().capabilities).toEqual([stableReadCapability]);
});
