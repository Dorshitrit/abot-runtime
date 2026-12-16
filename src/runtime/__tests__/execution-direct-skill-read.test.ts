import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { bindSkillRead, offerSkillRead } from "../steps/execution-agent/skill-reading.js";
import { createExecutionAgentDecisionFormat } from "../steps/execution-agent/format.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { projectStableExecutionDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { stableDecisionVariants, stableReadCapability } from "./support/stable-decision-fixture.js";
import { createFullCatalogDecisionFixture } from "./support/execution-full-catalog-fixture.js";
import { resolveToolSearch } from "../steps/execution-agent/tool-search.js";
import { projectAvailableSkillsInstructions } from "../knowledge-skills/available-skills-projection.js";
import {
  createKnowledgeSkillsRequestFixture, decision, exactSkillOutput, KNOWLEDGE_FIXTURE_DOCUMENTS as docs,
  messages, capsules,
} from "./support/knowledge-skills-request-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(() => { resetDebugLoggerConfig(); vi.restoreAllMocks(); });

test.each([false, true])("EA reads the exact names through one observation, pending search=%s", async (searched) => {
  const f = await createKnowledgeSkillsRequestFixture("execution-agent-v1");
  try {
    const answer = "Verified the two selected procedures.";
    const events = await f.run("Consult the Studio and Computer references.", [
      ...(searched ? [{ step: "execution.decision" as const, output: decision({ action: "search_tools", query: "list_skills" }) }] : []),
      { step: "execution.decision", output: input => {
        expect(f.store.read).not.toHaveBeenCalled();
        expect(JSON.stringify(messages(input))).not.toContain(docs[0].content);
        expect(input.format).toMatchObject({ schema: { properties: { decision: { anyOf: expect.arrayContaining([
          expect.objectContaining({ properties: expect.objectContaining({
            action: { type: "string", enum: ["read_skills"] },
            names: expect.objectContaining({ items: { type: "string", enum: docs.map(d => d.name) } }),
          }) }),
        ]) } } } });
        return decision({ action: "read_skills", names: docs.map(d => d.name) });
      } },
      { step: "execution.decision", output: input => {
        expect(exactSkillOutput(input, "read_skills")).toEqual({
          skills: docs.map(({ skillId, name, content }) => ({ skillId, name, content })),
        });
        const results = capsules(input, "runtime_tool_search_results_v1");
        expect(results).toHaveLength(searched ? 1 : 0);
        if (searched) expect(results[0]!.matches).toEqual([expect.objectContaining({ capabilityId: "list_skills" })]);
        return decision({ action: "respond" });
      } },
      { step: "execution.response", output: answer },
    ], answer);
    expect(events.filter(e => e.name === "tool.completed")).toHaveLength(1);
    expect(f.implementation.mock.calls.map(([params]) => params)).toEqual([
      { action: "read_skills", skillIds: docs.map(d => d.skillId) },
    ]);
  } finally { await f.dispose(); }
});

const reader = { ...stableReadCapability, capabilityId: "read_skills" };
const tools = [{ toolName: "abot_skills", operationId: reader.capabilityId,
  effect: "read_only" as const, catalogGroups: ["knowledge"], summary: "Read documents" }];

test.each([false, true])("EA binds only names offered for this decision, stable=%s", stable => {
  const skillRead = offerSkillRead(docs, [reader], tools)!;
  const options = { skillRead, allowUserInteraction: true };
  const format = stable ? projectStableExecutionDecisionFormat(options, []) : createExecutionAgentDecisionFormat(options);
  const parse = (names: unknown, extra = {}) => {
    const text = decision({ action: "read_skills", names, interaction: null, ...extra });
    return stable ? parseStableExecutionAgentDecisionOutput(text, options, format)
      : parseExecutionAgentDecisionOutput(text, options);
  };
  expect(stableDecisionVariants(format.schema).some(v => v.properties?.action?.enum?.includes("invoke_capability"))).toBe(false);
  expect(parse([docs[0].name])).toMatchObject({ ok: true, decision: {
    action: "invoke_capability", selectionControls: { skillIds: [docs[0].skillId] },
  } });
  for (const names of [[], ["unknown"], [docs[0].name, "missing"], [docs[0].skillId], [docs[0].name, docs[0].name]])
    expect(parse(names).ok).toBe(false);
  expect(parse([docs[0].name], { capabilityId: "create_skill" }).ok).toBe(false);
  expect(parseExecutionAgentDecisionOutput(decision({ action: "read_skills", names: [docs[0].name] }), {}).ok).toBe(false);
});

test("no offer with an empty catalog, missing authority or a substituting mutation", () => {
  expect(offerSkillRead([], [reader], tools)).toBeUndefined();
  expect(offerSkillRead(docs, [], tools)).toBeUndefined();
  expect(offerSkillRead(docs, [reader], [])).toBeUndefined();
  expect(offerSkillRead(docs, [{ ...reader, effect: "mutation" }], tools)).toBeUndefined();
  expect(bindSkillRead(undefined, [docs[0].name])).toBeUndefined();
});

test("EA preserves the authorized reader across unrelated discoveries without ranking it or expanding a miss", async () => {
  const directReader = { ...reader, catalogGroups: ["knowledge"] };
  const { request } = await createFullCatalogDecisionFixture([directReader, stableReadCapability]);
  const hit = resolveToolSearch(request, { action: "search_tools", query: "read_file" }, directReader);
  expect(hit.catalogGroupIds).toEqual(["read", "knowledge"]);
  expect(hit.discovery.capabilityIds).toEqual(["read_file"]);
  const miss = resolveToolSearch(request, { action: "search_tools", query: "absent" }, directReader);
  expect(miss.catalogGroupIds).toEqual([]);
  expect(miss.discovery.capabilityIds).toEqual([]);
});

test("EA shows a choice per duplicate and reads only the selected document through the adapter", async () => {
  const f = await createKnowledgeSkillsRequestFixture("execution-agent-v1");
  try {
    const shared = docs.map(doc => ({ ...doc, name: "Guide" }));
    f.store.list.mockReturnValue(shared.map(({ skillId, name, description }) => ({ skillId, name, description })));
    f.store.read.mockImplementation(id => shared.find(doc => doc.skillId === id));
    const answer = "Consulted the second guide.";
    await f.run("Consult the screen guide.", [
      { step: "execution.decision", output: input => {
        const prompt = messages(input).map(message => message.content).join("\n");
        expect(prompt).toContain(`Guide #1 [${docs[0].skillId}]: ${docs[0].description}`);
        expect(prompt).toContain(`Guide #2 [${docs[1].skillId}]: ${docs[1].description}`);
        expect(JSON.stringify(input.format)).toContain('["Guide #1","Guide #2"]');
        return decision({ action: "read_skills", names: ["Guide #2"] });
      } },
      { step: "execution.decision", output: input => {
        expect(exactSkillOutput(input, "read_skills")).toEqual({
          skills: [{ skillId: docs[1].skillId, name: "Guide", content: docs[1].content }],
        });
        expect(JSON.stringify(messages(input))).not.toContain(docs[0].content);
        return decision({ action: "respond" });
      } },
      { step: "execution.response", output: answer },
    ], answer);
    expect(f.store.read.mock.calls).toEqual([[docs[1].skillId]]);
  } finally { await f.dispose(); }
});

test("numbered choices preserve literal names, even when a name resembles a suffix or an ID", () => {
  const name = "Build [QA] " + "x".repeat(86);
  const skills = [
    { ...docs[0], name }, { ...docs[1], name },
    { ...docs[0], skillId: "other", name: docs[0].skillId },
    { ...docs[0], skillId: "literal", name: name + " #1" },
    { ...docs[0], skillId: "\uD800", name },
  ];
  const offer = offerSkillRead(skills, [reader], tools)!;
  const catalog = projectAvailableSkillsInstructions({ skills, directRead: offer.choices, context: {
    instructions: "", prompt: "Review", historyMessages: [],
    budget: { contextWindowTokens: 32000, outputReserveTokens: 1000, safetyReserveTokens: 200, attachmentReserveTokens: 100 },
  } });
  expect(catalog).toContain(JSON.stringify(name + " #2"));
  expect(offer.choices.map(entry => entry.name)).toEqual([name + " #2", name + " #3", docs[0].skillId, name + " #1"]);
  expect(bindSkillRead(offer, [name + " #3", docs[0].skillId, name + " #1"])?.selectionControls.skillIds)
    .toEqual([docs[1].skillId, "other", "literal"]);
  expect(bindSkillRead(offer, [name])).toBeUndefined();
  expect(bindSkillRead(offer, [name.replace("[QA]", "(QA)") + " #2"])).toBeUndefined();
});

test("nine documents sharing a name remain selectable, up to eight per decision", () => {
  const group = Array.from({ length: 9 }, (_, i) => ({ ...docs[0], skillId: "ref-" + i }));
  const offer = offerSkillRead(group, [reader], tools)!;
  const choices = offer.choices.map(entry => entry.name);
  expect(choices).toHaveLength(9);
  expect(bindSkillRead(offer, choices.slice(1))?.selectionControls.skillIds).toEqual(group.slice(1).map(d => d.skillId));
  expect(bindSkillRead(offer, choices)).toBeUndefined();
});
