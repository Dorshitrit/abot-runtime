import { describe, expect, test } from "vitest";

import { projectAnthropicFormat } from "./anthropic-format.js";
import { inlineSchemaDefinition } from "./inline-schema-definition.js";

const closed = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties, ...extra });
const wrap = (schema: Record<string, unknown>, name = "contract") => ({ type: "json_schema" as const, name, schema });

describe("anthropic format projection", () => {
  test("carries an object schema, unchanged, as the input of one declared tool", () => {
    const schema = closed({
      count: { type: "integer", minimum: 0, maximum: 5 },
      tags: { type: "array", minItems: 2, maxItems: 4, uniqueItems: true, items: { type: "string", maxLength: 8 } },
      kind: { oneOf: [{ type: "string", enum: ["a"] }, { type: "null" }] },
    });
    const projection = projectAnthropicFormat({ ...wrap(schema, "decision"), description: "Decide." });
    expect(projection).toEqual({
      transport: "tool", toolName: "decision", description: "Decide.", schema,
      enforcement: { strict: false, reason: "not_requested" },
      instructions: ["Return the result only by calling the decision tool exactly once. Do not answer in text."],
    });
    if (projection.transport !== "tool") throw new Error("expected tool transport");
    // The live contract travels verbatim: nothing is removed, rewritten or copied.
    expect(projection.schema).toBe(schema);
  });

  test.each([
    ["a small closed schema", closed({ summary: { type: "string" } })],
    ["many union-typed parameters", closed(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, { type: ["string", "null"] }])))],
    ["many optional parameters", { ...closed(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}`, { type: "string" }]))), required: [] }],
    ["an open object", closed({ data: { type: "object" } })],
    ["a recursive reference", { ...closed({ node: { $ref: "#/$defs/node" } }), $defs: { node: closed({ next: { anyOf: [{ $ref: "#/$defs/node" }, { type: "null" }] } }) } }],
  ])("uses the same tool transport for %s, whatever its size or shape", (_case, schema) => {
    expect(projectAnthropicFormat(wrap(schema))).toMatchObject({ transport: "tool", schema });
  });

  test("enforces a schema that asks for it and fits the provider's limits, sending a copy without the rejected array bound", () => {
    const schema = closed({ tags: { type: "array", maxItems: 4, items: { type: "string", maxLength: 8 } } });
    const projection = projectAnthropicFormat({ ...wrap(schema), strict: true });
    expect(projection).toMatchObject({
      transport: "tool",
      schema: closed({ tags: { type: "array", items: { type: "string", maxLength: 8 } } }),
      enforcement: { strict: true, removedConstraints: [{ keyword: "maxItems", path: "/properties/tags/maxItems" }] },
    });
    // The live contract is never changed; the runtime parser still validates it in full.
    expect(schema.properties.tags).toHaveProperty("maxItems", 4);
  });

  test.each([
    ["the caller withheld enforcement", closed({ a: { type: "string" } }), { strictTools: false }, "withheld"],
    ["a keyword the grammar cannot express", closed({ n: { type: "integer", minimum: 0 } }), {}, "unenforceable_keyword"],
    ["an open object", closed({ data: { type: "object" } }), {}, "open_object"],
    ["too many union-typed parameters", closed(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, { type: ["string", "null"] }]))), {}, "union_parameter_limit"],
  ])("sends a schema that asks for enforcement unchanged and unenforced when %s", (_case, schema, options, reason) => {
    const projection = projectAnthropicFormat({ ...wrap(schema), strict: true }, options);
    expect(projection).toMatchObject({ transport: "tool", enforcement: { strict: false, reason } });
    if (projection.transport !== "tool") throw new Error("expected tool transport");
    expect(projection.schema).toBe(schema);
  });

  test("only writes out the designated definition when that restores enforcement", () => {
    const shared = { type: "string" };
    const ref = { $ref: "#/$defs/shared" };
    const schema = { ...closed({ field: ref }), $defs: { shared } };
    const format = { ...wrap(schema), strict: true, inlineableDefinition: "shared" };
    expect(projectAnthropicFormat(format)).toMatchObject({ transport: "tool", schema: closed({ field: shared }),
      enforcement: { strict: true } });
    expect(projectAnthropicFormat(format, { strictTools: false })).toMatchObject({
      transport: "tool", schema, enforcement: { strict: false, reason: "withheld" },
    });
    expect(projectAnthropicFormat({ ...wrap(schema), strict: true })).toMatchObject({
      transport: "tool", schema, enforcement: { strict: false },
    });
    const otherReference = { ...closed({ field: ref, other: { $ref: "#/$defs/other" } }), $defs: { shared, other: shared } };
    const blocked = projectAnthropicFormat({ ...format, schema: otherReference });
    expect(blocked).toMatchObject({ transport: "tool", enforcement: { strict: false } });
    if (blocked.transport !== "tool") throw new Error("expected tool transport");
    expect(blocked.schema).toBe(otherReference);
  });

  test("only substitutes schema nodes, including properties whose names are schema keywords", () => {
    const ref = { $ref: "#/$defs/shared" };
    const target = { type: "string" };
    const other = { $ref: "#/$defs/other" };
    const body = closed({ $ref: ref, enum: { enum: [ref], default: ref }, list: { items: ref }, other });
    const schema = { ...body, $defs: { shared: target, other: { type: "integer" } } };
    expect(inlineSchemaDefinition(schema, "shared")).toEqual({
      ...closed({ $ref: target, enum: { enum: [ref], default: ref }, list: { items: target }, other }),
      $defs: { other: { type: "integer" } },
    });
    expect(body.properties.$ref).toBe(ref);
  });

  test("preserves the original schema when a reference has siblings or the chosen definition is recursive", () => {
    const ref = { $ref: "#/$defs/shared" };
    const sibling = { ...closed({ simple: ref, qualified: { ...ref, minLength: 2 } }), $defs: { shared: { type: "string" } } };
    const recursive = { ...closed({ simple: ref }), $defs: { shared: closed({ next: ref }) } };
    expect(inlineSchemaDefinition(sibling, "shared")).toBe(sibling);
    expect(inlineSchemaDefinition(recursive, "shared")).toBe(recursive);
  });

  test("uses a provider-safe tool name when the schema name is not one", () => {
    expect(projectAnthropicFormat(wrap(closed({ a: { type: "string" } }), "not a tool name")))
      .toMatchObject({ transport: "tool", toolName: "runtime_structured_output" });
    expect(projectAnthropicFormat(closed({ a: { type: "string" } })))
      .toMatchObject({ transport: "tool", toolName: "runtime_structured_output" });
  });

  test("describes a schema whose root is not an object as an instruction", () => {
    const projection = projectAnthropicFormat(wrap({ type: "array", items: { type: "object" } }));
    if (projection.transport !== "instruction") throw new Error("expected instruction transport");
    expect(projection.instructions[0]).toContain("Return exactly one JSON value that matches the schema");
    expect(projection.instructions[0]).not.toContain("JSON object");
    expect(projectAnthropicFormat(wrap({ anyOf: [closed({ a: { type: "string" } }), closed({ b: { type: "string" } })] })))
      .toMatchObject({ transport: "instruction" });
  });

  test("keeps plain text and schema-less JSON requests off the tool path", () => {
    expect(projectAnthropicFormat(undefined)).toEqual({ transport: "text" });
    expect(projectAnthropicFormat({ type: "text" })).toEqual({ transport: "text" });
    expect(projectAnthropicFormat("json")).toEqual({
      transport: "instruction", instructions: ["Return exactly one JSON object and nothing else. Do not add prose or code fences."],
    });
    expect(projectAnthropicFormat({ type: "json_object" })).toMatchObject({ transport: "instruction" });
  });

  test("rejects misplaced projection metadata on a bare schema", () => {
    expect(() => projectAnthropicFormat({ ...closed({ a: { type: "string" } }), postValidatedSchemaConstraints: [] }))
      .toThrow("Provider projection metadata requires a valid json_schema format wrapper.");
    expect(() => projectAnthropicFormat({ ...closed({}), inlineableDefinition: "shared" }))
      .toThrow("Provider projection metadata requires a valid json_schema format wrapper.");
  });
});
