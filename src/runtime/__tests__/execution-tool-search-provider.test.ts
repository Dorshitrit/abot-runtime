import { expect, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/policy/invocation-policy.js";
import { buildAnthropicMessagesPayload } from "../../model-gateway/providers/anthropic/payload.js";
import { buildOpenAIResponsesPayload } from "../../model-gateway/providers/openai/payload.js";
import type { ModelGatewayPolicyConfig, ModelGatewayRequest } from "../../model-gateway/types.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { createFullCatalogDecisionFixture, loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";
import { stableDecisionVariants } from "./support/stable-decision-fixture.js";

const search = { action: "search_tools", query: "run shell command" };
const searchDecision = JSON.stringify({ decision: search });

test.each([
  ["openai", "gpt-6-luna"],
  ["anthropic", "claude-haiku-5-5"],
] as const)("%s serializes the same discovery offer that EA can invoke", async (provider, model) => {
  const modelPolicy: ModelGatewayPolicyConfig = {
    providers: { [provider]: { type: provider } },
    profiles: { test: { provider, model, contextWindowTokens: 32000, options: { prompt_cache_options: { mode: "implicit" } } } },
    defaults: { profileId: "test" },
  };
  const catalog = loadFullExecutionCatalog();
  const createFixture = () => createFullCatalogDecisionFixture(catalog.descriptors, modelPolicy, catalog.availableTools,
    { searchTools: catalog.searchTools });
  const fixture = await createFixture();
  function providerInput(current = fixture) {
    const input = current.input();
    const requestBody: ModelGatewayRequest = {
      modelPolicy, modelStep: input.modelStep, format: input.format, messages: input.messages, agentMode: current.request.agentMode,
    };
    const wire = provider === "openai" ? buildOpenAIResponsesPayload(requestBody)
      : buildAnthropicMessagesPayload({ requestBody, invocation: resolveModelInvocation(requestBody) });
    expect(wire.model).toBe(model);
    const tools = JSON.stringify(wire.tools);
    expect(tools).toContain("search_tools");
    for (const { capabilityId } of input.capabilities) expect(tools).toContain(JSON.stringify(capabilityId));
    const serialized = JSON.stringify(wire);
    expect(serialized).not.toMatch(/keepToolIds|selectToolsToKeep|retainableToolIds|open_capability_scope/);
    expect(serialized.split(current.request.prompt)).toHaveLength(2);
    return serialized;
  }
  const initial = providerInput();
  expect(fixture.input().capabilities).toEqual([]);
  const { messages, contract } = fixture.input();
  // Local source hints can also mention search_tools. Check the base policy itself.
  const guidance = messages[0]!;
  expect(guidance.role).toBe("system");
  expect(guidance.content).toContain(search.action);
  expect(initial).toContain(JSON.stringify(guidance.content.trim()).slice(1, -1));
  expect(parseExecutionAgentDecisionOutput(searchDecision, contract)).toMatchObject({ ok: true, decision: search });
  expect(initial).not.toContain("catalogHint");
  expect(JSON.stringify(fixture.input().format.schema)).toContain('"respond"');
  await fixture.search("absent_fixture_xyz");
  expect(fixture.input().capabilities).toEqual([]);
  expect(providerInput()).toContain("no_matches");
  expect(providerInput().match(/catalogHint/g)).toHaveLength(1);
  expect(JSON.stringify(fixture.input().format.schema)).toContain('"blocked"');
  for (const id of ["search_local_files", "execute_command"]) expect(initial).not.toContain(id);
  const shellFixture = await createFixture();
  await shellFixture.search("run shell command");
  const shell = shellFixture.input();
  const offeredIds = shell.capabilities.map(tool => tool.capabilityId);
  expect(offeredIds[0]).toBe("execute_command");
  const result = shell.messages.find(message => message.content.includes('"kind":"runtime_tool_search_results_v1"'));
  const matches: { capabilityId: string }[] = JSON.parse(result!.content).matches;
  expect(matches.map(match => match.capabilityId)).toEqual(offeredIds);
  for (const match of matches) expect(match).not.toHaveProperty("priority");
  expect(providerInput(shellFixture)).toContain("execute_command");
  expect(catalog.availableTools.filter(tool => tool.pluginName === "exec" && tool.priority !== undefined))
    .toMatchObject([{ operationId: "execute_command", priority: 1 }]);
  await fixture.search("search_local_files");
  const offered = providerInput();
  expect(offered.match(/catalogHint/g)).toHaveLength(1);
  expect(offered).toContain("search_local_files");
  expect(offered).not.toContain("execute_command");
  await fixture.search("execute_command");
  const pair = providerInput();
  expect(fixture.input().capabilities.map(tool => tool.capabilityId)).toEqual(["execute_command", "search_local_files"]);
  const pairTokens = fixture.input().context.budget.estimatedInputTokens;
  const query = "read file write file workspace";
  await fixture.search(query);
  const offer = fixture.input().capabilities.map(tool => tool.capabilityId);
  expect(offer).toHaveLength(10);
  expect(offer).toContain("search_local_files");
  expect(offer).toContain("execute_command");
  const full = providerInput();
  const fullTokens = fixture.input().context.budget.estimatedInputTokens;
  expect(pairTokens).toBeLessThan(fullTokens);
  expect(Buffer.byteLength(pair)).toBeLessThan(Buffer.byteLength(full));
  for (const id of offer.filter(id => !["search_local_files", "execute_command"].includes(id)))
    expect(pair).not.toContain(JSON.stringify(id));
  await fixture.search(query);
  expect(fixture.input().capabilities.map(tool => tool.capabilityId)).toEqual(offer);
  const repeated = fixture.input().messages.find(item => item.content.includes('"kind":"runtime_tool_search_results_v1"'));
  expect(JSON.parse(repeated!.content).searchHistory).toMatchObject({
    attemptsThisRequest: 5, recent: [
      { query: "search_local_files", attempts: 1 }, { query: "execute_command", attempts: 1 },
      { query, attempts: 2, returned: 10 },
    ],
  });
  expect(providerInput().match(/attemptsThisRequest/g)).toHaveLength(1);
  expect(fixture.input().context.budget.estimatedInputTokens).toBe(fullTokens);
  expect(Buffer.byteLength(providerInput())).toBe(Buffer.byteLength(full));
  await fixture.search("unmatched_xyz");
  const afterMiss = providerInput();
  expect(afterMiss).toContain("unmatched_xyz");
  expect(afterMiss).toContain("no_matches");
  expect(fixture.input().capabilities.map(tool => tool.capabilityId)).toEqual(offer);
});

test("an empty registry gives the EA no instruction to search", async () => {
  const fixture = await createFullCatalogDecisionFixture([]);
  const input = fixture.input();
  expect(input.contract.allowToolSearch).toBe(false);
  const instructions = input.messages.filter(message => message.role === "system").map(message => message.content).join("\n");
  expect(input.capabilities).toEqual([]);
  const actions = stableDecisionVariants(input.format.schema).flatMap(variant => variant.properties?.action?.enum ?? []);
  expect(actions).toContain("respond");
  for (const action of ["search_tools", "invoke_capability", "invoke_capabilities"]) {
    expect(actions).not.toContain(action);
  }
  expect(parseExecutionAgentDecisionOutput(searchDecision, input.contract).ok).toBe(false);
  expect(instructions).not.toContain("search_tools");
  expect(JSON.stringify(input.messages)).not.toContain("catalogHint");
});
