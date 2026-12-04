import { describe, expect, test } from "vitest";

import { projectAnthropicStrictSchema } from "./anthropic-strict-schema.js";

const closed = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties, ...extra });
const fields = (count: number, schema: Record<string, unknown>) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`f${index}`, schema]));

describe("anthropic strict schema projection", () => {
  test("removes every array upper bound, names each removal, and leaves the original untouched", () => {
    const schema = closed({
      list: { type: "array", maxItems: 3, minItems: 1, items: closed({ tags: { type: "array", maxItems: 2, items: { type: "string", minLength: 1, maxLength: 8 } } }) },
      choice: { anyOf: [{ type: "array", maxItems: 5, items: { type: "string" } }, { type: "null" }] },
    });
    const original = JSON.stringify(schema);
    const projection = projectAnthropicStrictSchema(schema);
    if (!projection.enforceable) throw new Error(`expected an enforceable schema, got ${projection.obstacle}`);
    expect(projection.removedConstraints).toEqual([
      { keyword: "maxItems", path: "/properties/list/maxItems" },
      { keyword: "maxItems", path: "/properties/list/items/properties/tags/maxItems" },
      { keyword: "maxItems", path: "/properties/choice/anyOf/0/maxItems" },
    ]);
    expect(JSON.stringify(projection.schema)).not.toContain("maxItems");
    // Everything else, string bounds included, travels as written.
    expect(JSON.stringify(projection.schema)).toBe(JSON.stringify(schema, (key, value: unknown) => (key === "maxItems" ? undefined : value)));
    expect(JSON.stringify(schema)).toBe(original);
  });

  test("treats a property that is merely named like a keyword as data", () => {
    const schema = closed({ maxItems: { type: "integer" }, minimum: { type: "string" } });
    expect(projectAnthropicStrictSchema(schema)).toEqual({ enforceable: true, schema, removedConstraints: [] });
  });

  test.each([
    ["sixteen union-typed parameters", closed(fields(16, { type: ["string", "null"] })), undefined],
    ["seventeen union-typed parameters", closed(fields(17, { type: ["string", "null"] })), "union_parameter_limit"],
    ["twenty-four optional parameters", { ...closed(fields(24, { type: "string" })), required: [] }, undefined],
    ["twenty-five optional parameters", { ...closed(fields(25, { type: "string" })), required: [] }, "optional_parameter_limit"],
    ["a minimum of one item", closed({ list: { type: "array", minItems: 1, items: { type: "string" } } }), undefined],
    ["a minimum of two items", closed({ list: { type: "array", minItems: 2, items: { type: "string" } } }), "array_bound"],
    ["a nested open object", closed({ data: closed({ inner: { type: "object", properties: {} } }) }), "open_object"],
    ["a numeric bound", closed({ count: { type: "integer", maximum: 5 } }), "unenforceable_keyword"],
    ["a oneOf choice", closed({ kind: { oneOf: [{ type: "string" }, { type: "null" }] } }), "unenforceable_keyword"],
    ["a reference", { ...closed({ node: { $ref: "#/$defs/node" } }), $defs: { node: closed({ name: { type: "string" } }) } }, "unenforceable_keyword"],
    ["an object as an enum value", closed({ kind: { enum: [{ a: 1 }] } }), "complex_enum_value"],
  ])("decides enforceability from the documented limits for %s", (_case, schema, obstacle) => {
    const projection = projectAnthropicStrictSchema(schema);
    expect(projection.enforceable ? undefined : projection.obstacle).toBe(obstacle);
  });

  test("for a required response, removes every documented-unsupported bound and accepts local references", () => {
    const schema = {
      ...closed({
        count: { type: "integer", minimum: 1, maximum: 5 },
        list: { type: "array", minItems: 2, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 8 } },
        node: { $ref: "#/$defs/node" },
      }),
      $defs: { node: closed({ ratio: { type: "number", exclusiveMinimum: 0, multipleOf: 0.5 } }) },
    };
    const original = JSON.stringify(schema);
    // A tool schema keeps today's projection: the same schema is not enforceable there.
    expect(projectAnthropicStrictSchema(schema)).toMatchObject({ enforceable: false, obstacle: "unenforceable_keyword" });
    const projection = projectAnthropicStrictSchema(schema, { removeUnsupportedBounds: true });
    if (!projection.enforceable) throw new Error(`expected an enforceable schema, got ${projection.obstacle}`);
    expect(projection.removedConstraints).toEqual([
      { keyword: "minimum", path: "/properties/count/minimum" },
      { keyword: "maximum", path: "/properties/count/maximum" },
      { keyword: "minItems", path: "/properties/list/minItems" },
      { keyword: "maxItems", path: "/properties/list/maxItems" },
      { keyword: "minLength", path: "/properties/list/items/minLength" },
      { keyword: "maxLength", path: "/properties/list/items/maxLength" },
      { keyword: "exclusiveMinimum", path: "/$defs/node/properties/ratio/exclusiveMinimum" },
      { keyword: "multipleOf", path: "/$defs/node/properties/ratio/multipleOf" },
    ]);
    expect(JSON.stringify(projection.schema)).toContain("\"$ref\":\"#/$defs/node\"");
    expect(JSON.stringify(schema)).toBe(original);
  });

  test.each([
    ["a minimum of one item", closed({ list: { type: "array", minItems: 1, items: { type: "string" } } }), undefined],
    ["an external reference", closed({ node: { $ref: "https://example.com/node.json" } }), "unenforceable_keyword"],
    ["a oneOf choice", closed({ kind: { oneOf: [{ type: "string" }, { type: "null" }] } }), "unenforceable_keyword"],
    ["seventeen union-typed parameters", closed(fields(17, { type: ["string", "null"] })), "union_parameter_limit"],
  ])("still applies the documented limits to a required response for %s", (_case, schema, obstacle) => {
    const projection = projectAnthropicStrictSchema(schema, { removeUnsupportedBounds: true });
    expect(projection.enforceable ? undefined : projection.obstacle).toBe(obstacle);
  });
});
