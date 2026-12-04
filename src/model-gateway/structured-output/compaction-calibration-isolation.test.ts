import { expect, test } from "vitest";
import { resolveModelInvocation } from "../invocation-policy.js";
import { buildLlamaCppChatPayload } from "../providers/llamacpp/payload.js";
import { buildOllamaPayload } from "../providers/ollama/payload.js";
import { buildOpenAIInputTokenCountPayload, buildOpenAIResponsesPayload } from "../providers/openai/payload.js";
import type { ModelGatewayRequest, ModelGatewayJsonSchemaFormat } from "../types.js";

const format: ModelGatewayJsonSchemaFormat = {
  type: "json_schema",
  name: "checkpoint",
  strict: true,
  calibrationInstructions: "omit",
  schema: {
    type: "object",
    properties: { digest: { type: "string" } },
    required: ["digest"],
    additionalProperties: false,
  },
};

function compactionRequest(provider: "openai" | "ollama" | "llamacpp", modelStep: string): ModelGatewayRequest {
  return {
    agentMode: "reasoning",
    modelStep,
    format,
    messages: [{ role: "system", content: "minimal-owned-contract" }],
    modelPolicy: {
      providers: { fixture: { type: provider } },
      profiles: {
        fixture: {
          provider: "fixture",
          model: "fixture-model",
          contextWindowTokens: 32000,
          calibration: {
            "context.compact": {
              instructions: ["CALIBRATION_ONLY"], generation: { temperature: 0.25 },
              format: { ...format, name: "calibrated", schema: { type: "object", properties: { FOREIGN_FIELD: { type: "string" } } } },
            },
          },
        },
      },
      defaults: { profileId: "fixture", steps: { [modelStep]: "context.compact", "worker.decision": "context.compact" } },
    },
  };
}

test.each([
  ["openai", "context.compact"], ["ollama", "context.compact"],
  ["openai", "super.compact.whole_source"], ["ollama", "super.compact.whole_source"],
] as const)("%s omits only explicitly isolated %s calibration for count and send", (provider, modelStep) => {
  const input = compactionRequest(provider, modelStep);
  const original = structuredClone(input);
  const invocation = resolveModelInvocation(input);
  expect(invocation.instructions).toBeUndefined();
  expect(invocation.profile.generation.temperature).toBe(0.25);
  expect(invocation.model).toBe("fixture-model");
  const builders = provider === "openai"
    ? [buildOpenAIInputTokenCountPayload, buildOpenAIResponsesPayload]
    : [buildOllamaPayload];
  for (const build of builders) {
    const payload = build(input);
    expect(JSON.stringify(payload)).not.toContain("CALIBRATION_ONLY");
    expect(JSON.stringify(payload)).not.toContain("calibrationInstructions");
    expect(JSON.stringify(payload)).toContain("digest");
    expect(JSON.stringify(payload)).not.toContain("FOREIGN_FIELD");
    for (const ordinary of [
      { ...input, format: { ...format, calibrationInstructions: undefined } },
      { ...input, modelStep: "worker.decision" },
      { ...input, format: "json" },
    ]) expect(JSON.stringify(build(ordinary))).toContain("CALIBRATION_ONLY");
  }
  expect(input).toEqual(original);
});

test("llama.cpp sends the caller schema with the selected compactor's generation settings", () => {
  const requestBody = compactionRequest("llamacpp", "super.compact.whole_source");
  const payload = buildLlamaCppChatPayload({ endpoint: "chat", requestBody, invocation: resolveModelInvocation(requestBody) });
  expect(payload.temperature).toBe(0.25);
  expect(payload.response_format).toEqual({
    type: "json_schema", json_schema: { name: format.name, strict: true, schema: format.schema },
  });
  expect(JSON.stringify(payload.messages)).not.toContain("CALIBRATION_ONLY");
});
