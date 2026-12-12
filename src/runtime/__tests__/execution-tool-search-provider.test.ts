import { expect, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/policy/invocation-policy.js";
import { buildAnthropicMessagesPayload } from "../../model-gateway/providers/anthropic/payload.js";
import { buildOpenAIResponsesPayload } from "../../model-gateway/providers/openai/payload.js";
import type { ModelGatewayPolicyConfig, ModelGatewayRequest } from "../../model-gateway/types.js";
import { createFullCatalogDecisionFixture, loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";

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
  const fixture = await createFullCatalogDecisionFixture(catalog.descriptors, modelPolicy, catalog.availableTools);
  function providerInput() {
    const input = fixture.input();
    const requestBody: ModelGatewayRequest = {
      modelPolicy, modelStep: input.modelStep, format: input.format, messages: input.messages, agentMode: fixture.request.agentMode,
    };
    const wire = provider === "openai" ? buildOpenAIResponsesPayload(requestBody)
      : buildAnthropicMessagesPayload({ requestBody, invocation: resolveModelInvocation(requestBody) });
    expect(wire.model).toBe(model);
    expect(JSON.stringify(wire.tools)).toContain("search_tools");
    expect(JSON.stringify(wire)).not.toContain("open_capability_scope");
    expect(JSON.stringify(wire).split(fixture.request.prompt)).toHaveLength(2);
    return JSON.stringify(wire);
  }
  const initial = providerInput();
  expect(fixture.input().capabilities).toEqual([]);
  expect(initial).toContain("Search the catalog before declaring a needed operation unavailable");
  expect(JSON.stringify(fixture.input().format.schema)).toContain('"respond"');
  await fixture.search("absent_fixture_xyz");
  expect(fixture.input().capabilities).toEqual([]);
  expect(providerInput()).toContain("no_matches");
  expect(JSON.stringify(fixture.input().format.schema)).toContain('"blocked"');
  for (const id of ["read_text", "create_text"]) expect(initial).not.toContain(id);
  await fixture.search("run shell command");
  const shell = fixture.input();
  expect(shell.capabilities[0]?.capabilityId).toBe("execute_command");
  const result = shell.messages.find(message => message.content.includes('"kind":"runtime_tool_search_results_v1"'));
  const first = JSON.parse(result!.content).matches[0];
  expect(first.capabilityId).toBe("execute_command");
  expect(first).not.toHaveProperty("priority");
  expect(providerInput()).toContain("execute_command");
  expect(catalog.availableTools.filter(tool => tool.pluginName === "exec" && tool.priority !== undefined))
    .toMatchObject([{ operationId: "execute_command", priority: 1 }]);
  await fixture.search("read_text");
  const offered = providerInput();
  expect(offered).toContain("read_text");
  expect(offered).not.toContain("create_text");
  const query = "read file write file workspace";
  await fixture.search(query);
  const offer = fixture.input().capabilities.map(tool => tool.capabilityId);
  expect(offer).toHaveLength(10);
  expect(offer).toContain("read_text");
  expect(offer).toContain("create_text");
  expect(JSON.stringify(fixture.input().format.schema)).toContain('"keepToolIds"');
  const firstTurnTokens = fixture.input().context.budget.estimatedInputTokens;
  await fixture.retain(offer);
  const full = providerInput();
  const fullTokens = fixture.input().context.budget.estimatedInputTokens;
  await fixture.search(query);
  await fixture.retain(["read_text", "create_text"]);
  const retained = providerInput();
  expect(fixture.input().capabilities.map(tool => tool.capabilityId).sort()).toEqual(["create_text", "read_text"]);
  expect(JSON.stringify(fixture.input().format.schema)).not.toContain('"keepToolIds"');
  for (const id of offer.filter(id => !["read_text", "create_text"].includes(id)))
    expect(retained).not.toContain(JSON.stringify(id));
  const retainedTokens = fixture.input().context.budget.estimatedInputTokens;
  expect(retainedTokens).toBeLessThan(fullTokens);
  expect(firstTurnTokens + retainedTokens).toBeLessThan(2 * fullTokens);
  expect(Buffer.byteLength(retained)).toBeLessThan(Buffer.byteLength(full));
  await fixture.search("unmatched_xyz");
  const afterMiss = providerInput();
  expect(afterMiss).toContain("unmatched_xyz");
  expect(afterMiss).toContain("no_matches");
  expect(fixture.input().capabilities.map(tool => tool.capabilityId).sort()).toEqual(["create_text", "read_text"]);
  for (const id of offer.filter(id => !["read_text", "create_text"].includes(id)))
    expect(afterMiss).not.toContain(JSON.stringify(id));
});

test("an empty registry gives the EA no instruction to search", async () => {
  const fixture = await createFullCatalogDecisionFixture([]);
  const input = fixture.input();
  expect(input.contract.allowToolSearch).toBe(false);
  const instructions = input.messages.filter(message => message.role === "system").map(message => message.content).join("\n");
  expect(instructions).toContain("No capability execution is available");
  expect(instructions).not.toContain("Search the catalog before declaring a needed operation unavailable");
});
