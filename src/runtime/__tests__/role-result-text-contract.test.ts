import { expect, test } from "vitest";
import type { ModelGatewayJsonSchemaFormat } from "../../model-gateway/types.js";
import {
  createWorkerDecisionFormat,
  parseWorkerDecisionOutput,
} from "../steps/worker-decision/index.js";

const LONG_RESULT = "Result data ".repeat(900);
const action = "return_failure";
const field = "reason";

function terminalVariant(format: ModelGatewayJsonSchemaFormat, action: string) {
  const schema = format.schema as {
    properties: {
      decision: {
        anyOf: {
          required: string[];
          additionalProperties: boolean;
          properties: Record<string, unknown> & { action: { enum: string[] } };
        }[];
      };
    };
  };
  const variant = schema.properties.decision.anyOf.find(
    (entry) => entry.properties.action.enum.includes(action),
  );
  expect(variant).toBeDefined();
  return variant!;
}

test("Worker failure accepts complete long text while preserving its terminal shape", () => {
  expect(LONG_RESULT.length).toBeGreaterThan(8_192);
  const value = { action, [field]: LONG_RESULT.trim() };
  expect(parseWorkerDecisionOutput(JSON.stringify({ decision: value }))).toEqual({
    ok: true,
    decision: value,
  });
  const definition = createWorkerDecisionFormat();
  const variant = terminalVariant(definition, action);
  expect(variant.required).toEqual(["action", field]);
  expect(variant.additionalProperties).toBe(false);
  expect(variant.properties[field]).toEqual({ type: "string", minLength: 1 });
  expect(definition.postValidatedSchemaConstraints).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        path: expect.stringContaining(`/properties/${field}/maxLength`),
      }),
    ]),
  );
});

test("Worker failure still rejects absent, malformed, empty and whitespace-only text", () => {
  for (const value of [undefined, null, 17, {}, [], "", " \n\t "]) {
    expect(parseWorkerDecisionOutput(JSON.stringify({ decision: { action, [field]: value } })))
      .toMatchObject({ ok: false, stage: "domain_parser" });
  }
  expect(parseWorkerDecisionOutput(JSON.stringify({
    decision: { action, [field]: LONG_RESULT, extra: "unsupported" },
  }))).toMatchObject({ ok: false, stage: "domain_parser" });
});
