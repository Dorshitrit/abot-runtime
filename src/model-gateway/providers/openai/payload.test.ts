import { describe, expect, test } from "vitest";

import type { ModelGatewayRequest } from "../../types.js";
import {
  buildOpenAIInputTokenCountPayload,
  buildOpenAIResponsesPayload,
} from "./payload.js";

function createCalibratedReasoningNoneRequest(): ModelGatewayRequest {
  return {
    agentMode: "deep",
    modelStep: "tool_payload.raw",
    messages: [{ role: "user", content: "Return the literal payload." }],
    modelPolicy: {
      providers: { remote: { type: "openai" } },
      profiles: {
        luna: {
          provider: "remote",
          model: "gpt-test-luna",
          contextWindowTokens: 128_000,
          supportsThinking: true,
          generation: { temperature: 0.2, topP: 0.9 },
          calibration: {
            "toolPayload.raw": {
              generation: { reasoningEffort: "none" },
            },
          },
        },
      },
      defaults: {
        profileId: "luna",
        steps: { "tool_payload.raw": "toolPayload.raw" },
      },
    },
  };
}

describe("OpenAI payload input authority", () => {
  test("projects calibrated none as explicit provider reasoning", () => {
    const payload = buildOpenAIResponsesPayload(
      createCalibratedReasoningNoneRequest(),
    );

    expect(payload.reasoning).toEqual({ effort: "none" });
    expect(payload.temperature).toBe(0.2);
    expect(payload.top_p).toBe(0.9);
  });

  test("retains explicit none in the input-token payload", () => {
    const payload = buildOpenAIInputTokenCountPayload(
      createCalibratedReasoningNoneRequest(),
    );

    expect(payload.reasoning).toEqual({ effort: "none" });
    expect(payload).not.toHaveProperty("temperature");
    expect(payload).not.toHaveProperty("top_p");
  });

  test("counts and sends the same strict Worker schema without the uniqueItems constraint", () => {
    const variant = (refs: string[], unique: boolean) => ({
      type: "object", additionalProperties: false, required: ["assessment"],
      properties: { assessment: {
        type: "object", additionalProperties: false, required: ["evidenceRefs"],
        properties: { evidenceRefs: {
          type: "array", maxItems: refs.length, ...(unique ? { uniqueItems: true } : {}),
          items: refs.length ? { type: "string", enum: refs } : { type: "string" },
        } },
      } },
    });
    const format = (unique: boolean) => ({
      type: "json_schema", name: "worker_evidence_and_selection", strict: true,
      schema: {
        type: "object", additionalProperties: false, required: ["decision"],
        properties: { decision: { anyOf: [variant([], unique), variant(["a", "b"], unique)] } },
      },
    });
    const request: ModelGatewayRequest = {
      ...createCalibratedReasoningNoneRequest(), modelStep: "worker.decision", format: format(true),
    };
    const expected = { format: format(false) };
    expect(buildOpenAIInputTokenCountPayload(request).text).toEqual(expected);
    const diagnostics: unknown[] = [];
    const payload = buildOpenAIResponsesPayload(request, {
      onFormatProjection: (entries) => diagnostics.push(...entries),
    });
    expect(payload.text).toEqual(expected);
    expect(diagnostics).toEqual([0, 1].map((index) => ({
      action: "removed", schemaName: "worker_evidence_and_selection",
      reason: "openai_unsupported_schema_constraint", keyword: "uniqueItems",
      path: `/properties/decision/anyOf/${index}/properties/assessment/properties/evidenceRefs/uniqueItems`,
    })));
    expect(request.format).toEqual(format(true));
  });

  test("preserves property names, references and literal data when projecting a bare schema", () => {
    const field = { type: "array", items: { type: "integer" }, minItems: 1 };
    const schema = {
      type: "object", required: ["uniqueItems"], additionalProperties: false,
      properties: { uniqueItems: { $ref: "#/$defs/uniqueItems" } },
      $defs: { uniqueItems: { ...field, uniqueItems: false } },
      examples: [{ uniqueItems: [1, 1] }],
    };
    const request: ModelGatewayRequest = {
      ...createCalibratedReasoningNoneRequest(), modelStep: "capability.controls", format: schema,
    };
    const expected = { ...schema, $defs: { uniqueItems: field } };
    for (const build of [buildOpenAIInputTokenCountPayload, buildOpenAIResponsesPayload]) {
      expect(build(request)).toHaveProperty("tools.0.parameters", expected);
    }
    expect(schema.$defs.uniqueItems.uniqueItems).toBe(false);
  });

  test("only projects schema keywords, retaining escaped field names and literal values", () => {
    const item = { type: "array", items: { type: "string" } };
    const field = { type: "array", items: { ...item, uniqueItems: true } };
    const schema = { type: "object", properties: { "tags/~": field }, default: { uniqueItems: true } };
    const diagnostics: unknown[] = [];
    const payload = buildOpenAIResponsesPayload(
      { ...createCalibratedReasoningNoneRequest(), format: schema },
      { onFormatProjection: (entries) => diagnostics.push(...entries) },
    );
    expect(payload).toHaveProperty("text.format.schema", {
      ...schema, properties: { "tags/~": { type: "array", items: item } },
    });
    expect(diagnostics).toEqual([expect.objectContaining({ path: "/properties/tags~1~0/items/uniqueItems" })]);
  });
});
