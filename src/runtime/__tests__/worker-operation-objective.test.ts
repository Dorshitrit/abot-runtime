import { expect, test } from "vitest";
import { validateJsonSchemaValue } from "../model/json-schema-value.js";
import { createWorkerDecisionFormat } from "../steps/worker-decision/format.js";
import { parseWorkerDecisionOutput } from "../steps/worker-decision/parser.js";

// All three choose the target up front. Only the latter two leave any controls open.
const text = { type: "string", minLength: 1, maxLength: 64 } as const;
const bound = {
  capabilityId: "example.inspect", summary: "Inspect a target.", selectionControlIds: ["target"],
  controls: {
    type: "object", additionalProperties: false, required: ["target"], properties: { target: text },
  },
} as const;
const optional = {
  ...bound, capabilityId: "example.search",
  controls: { ...bound.controls, properties: { target: text, filter: text } },
};
const payload = { ...optional, capabilityId: "example.write", requiresPayloadAuthoringObjective: true as const };
const capabilities = [bound, optional, payload];
const common = { intent: "Checking the record.", selectionControls: { target: "catalog" } };
const inspect = { ...common, capabilityId: bound.capabilityId };
const search = { ...common, capabilityId: optional.capabilityId };
const filtered = { ...search, operationObjective: "Find blue items in the catalog." };
const write = { ...common, capabilityId: payload.capabilityId, authoringObjective: "Draft the catalog summary." };
const single = (invocation: object) => ({ action: "invoke_capability", ...invocation });
const batch = (...invocations: object[]) => ({ action: "invoke_capabilities", invocations });

function parse(decision: object) {
  return parseWorkerDecisionOutput(JSON.stringify({ decision }), undefined, {
    availableCapabilities: capabilities, maxBatchCapabilityExecutions: 3,
  });
}

test.each([false, true])("identical selection controls keep distinct objective contracts (reverse %s)", reverse => {
  const { schema } = createWorkerDecisionFormat({
    capabilities: reverse ? [...capabilities].reverse() : capabilities, maxBatchCapabilityExecutions: 3,
  });
  for (const decision of [single(inspect), single(filtered), single(write), batch(inspect, filtered, write)]) {
    expect(validateJsonSchemaValue(schema, { decision })).toBeUndefined();
    expect(parse(decision)).toEqual({ ok: true, decision });
  }
  for (const decision of [
    single(search), batch(inspect, search), single({ ...inspect, operationObjective: "Inspect." }),
    single({ ...write, operationObjective: "Replace the catalog." }),
    single({ ...filtered, capabilityId: payload.capabilityId }),
  ]) {
    expect(validateJsonSchemaValue(schema, { decision })).toBeDefined();
    expect(parse(decision).ok).toBe(false);
  }
});

test("a display intent cannot fill a missing or empty task even when all remaining controls are optional", () => {
  for (const operationObjective of [undefined, null, "   "]) {
    expect(parse(batch(inspect, { ...search, operationObjective }))).toMatchObject({
      ok: false, issues: expect.arrayContaining([
        expect.objectContaining({ path: "decision.invocations[1].operationObjective" }),
      ]),
    });
  }
});

test("the parser discards an inapplicable null objective without changing a bound target or payload", () => {
  expect(parse(single({ ...inspect, operationObjective: null }))).toEqual({
    ok: true, decision: single(inspect),
  });
  expect(parse(batch(filtered, { ...write, operationObjective: null }))).toEqual({
    ok: true, decision: batch(filtered, write),
  });
});
