import { expect, test } from "vitest";
import { resolveModelInvocation } from "../../model-gateway/policy/invocation-policy.js";
import { buildAnthropicMessagesPayload } from "../../model-gateway/providers/anthropic/payload.js";
import { buildOpenAIResponsesPayload } from "../../model-gateway/providers/openai/payload.js";
import type { ModelGatewayJsonSchemaFormat, ModelGatewayPolicyConfig, ModelGatewayRequest } from "../../model-gateway/types.js";
import { createFullCatalogDecisionFixture, loadFullExecutionCatalog } from "./support/execution-full-catalog-fixture.js";

type Schema = Record<string, unknown>;
type Provider = "anthropic" | "openai";
const providers: Provider[] = ["anthropic", "openai"];
const models = { anthropic: "claude-haiku-5-5", openai: "gpt-6-luna" };
const interactionReference = { $ref: "#/$defs/interaction" };

async function createWireFixture(provider: Provider) {
  const modelPolicy: ModelGatewayPolicyConfig = {
    defaults: { profileId: "test" },
    providers: { [provider]: { type: provider } },
    profiles: { test: {
      provider, model: models[provider], contextWindowTokens: 32000,
      options: { prompt_cache_options: { mode: "implicit" } },
    } },
  };
  const catalog = loadFullExecutionCatalog();
  const fixture = await createFullCatalogDecisionFixture(catalog.descriptors, modelPolicy, catalog.availableTools,
    { allowUserInteraction: true });
  function decisionTool() {
    const input = fixture.input();
    const requestBody: ModelGatewayRequest = {
      modelPolicy, modelStep: input.modelStep, format: input.format,
      messages: input.messages, agentMode: fixture.request.agentMode,
    };
    const payload = provider === "openai" ? buildOpenAIResponsesPayload(requestBody)
      : buildAnthropicMessagesPayload({ requestBody, invocation: resolveModelInvocation(requestBody) });
    const [tool] = payload.tools as { name: string; input_schema?: Schema; parameters?: Schema; strict?: boolean }[];
    expect(tool?.name).toBe("execution_agent_decision");
    const schema = (provider === "openai" ? tool!.parameters : tool!.input_schema)!;
    return { canonical: (input.format as ModelGatewayJsonSchemaFormat).schema, schema, strict: tool!.strict };
  }
  return { fixture, decisionTool };
}

function interactionSlots(node: unknown): Schema[] {
  if (Array.isArray(node)) return node.flatMap(interactionSlots);
  if (!node || typeof node !== "object") return [];
  const record = node as Schema;
  const field = (record.properties as Schema | undefined)?.interaction as Schema | undefined;
  return [...(field ? [field] : []), ...Object.values(record).flatMap(interactionSlots)];
}

test.each(providers)("%s keeps the initial decision strict before and after the working directory is set", async (provider) => {
  const { fixture, decisionTool } = await createWireFixture(provider);
  function checkInitialDecision() {
    const { canonical, schema, strict } = decisionTool();
    const definition = (canonical.$defs as Schema).interaction;
    expect(definition).toBeDefined();
    const sharedSlots = interactionSlots(canonical.properties);
    expect(sharedSlots.length).toBeGreaterThan(1);
    for (const slot of sharedSlots) expect(slot).toEqual(interactionReference);
    expect(strict).toBe(true);
    if (provider === "openai") {
      expect(schema).toEqual(canonical);
    } else {
      expect(JSON.stringify(schema)).not.toContain('"$ref"');
      const slots = interactionSlots(schema.properties);
      expect(slots).toHaveLength(sharedSlots.length);
      for (const slot of slots) expect(slot).toEqual(definition);
    }
  }
  checkInitialDecision();
  await fixture.establishWorkingDirectory(".");
  checkInitialDecision();
});

test.each(providers)("%s sends the shared schema after a single-tool and a multi-tool search", async (provider) => {
  for (const query of ["list_skills", "create reminder"]) {
    const { fixture, decisionTool } = await createWireFixture(provider);
    await fixture.establishWorkingDirectory(".");
    const head = await fixture.search(query);
    const call = head.state.calls.find(({ callId }) => callId === head.state.activeCallId);
    const offered = call?.capabilityDiscovery?.capabilityIds ?? [];
    const { canonical, schema, strict } = decisionTool();
    if (query === "list_skills") {
      expect(offered).toEqual(["list_skills"]);
      const formatted = JSON.stringify(canonical);
      expect(formatted).not.toContain('"workPlan"');
      const references = new Set(formatted.match(/#\/\$defs\/[A-Za-z0-9_]+/g));
      expect([...references]).toEqual([interactionReference.$ref]);
    } else {
      expect(offered.length).toBeGreaterThan(1);
    }
    expect(strict).toBe(provider === "openai" ? true : undefined);
    expect(schema).toEqual(canonical);
    const fields = interactionSlots(schema.properties);
    expect(fields.length).toBeGreaterThan(2);
    for (const field of fields) expect(field).toEqual(interactionReference);
  }
});
