import { isPlainObject } from "./format-contract.js";

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "dependentSchemas", "dependencies", "definitions", "$defs"]);
const SCHEMA_CHILDREN = new Set([
  "anyOf", "allOf", "oneOf", "not", "if", "then", "else", "propertyNames", "items", "prefixItems",
  "additionalProperties", "additionalItems", "contains", "unevaluatedItems", "unevaluatedProperties", "contentSchema",
]);

/** Only caller-owned, self-contained definitions can safely move to another schema location. */
function isSelfContained(value: unknown): boolean {
  return value === null || typeof value !== "object" ||
    Object.entries(value).every(([key, child]) => !key.startsWith("$") && isSelfContained(child));
}

/** Write out a single definition's standalone references. Other definitions and literal JSON values keep their meaning. */
export function inlineSchemaDefinition(schema: Record<string, unknown>, name?: string): Record<string, unknown> {
  const defs = schema.$defs;
  if (typeof name !== "string" || !/^[A-Za-z0-9_-]+$/.test(name) || !isPlainObject(defs) || !Object.hasOwn(defs, name))
    return schema;
  const { [name]: definition, ...remaining } = defs;
  if (!isPlainObject(definition) || !isSelfContained(definition)) return schema;
  const ref = `#/$defs/${name}`;
  let replaced = false;
  let safe = true;

  function visit(node: unknown): unknown {
    if (!isPlainObject(node)) return node;
    if (Object.hasOwn(node, "$id") || Object.hasOwn(node, "$dynamicRef") || Object.hasOwn(node, "$recursiveRef")) safe = false;
    if (node.$ref === ref && Object.keys(node).length === 1) {
      replaced = true;
      return definition;
    }
    if (typeof node.$ref === "string" && (node.$ref === ref || node.$ref.startsWith(ref + "/") || node.$ref.includes("%"))) safe = false;
    return Object.fromEntries(Object.entries(node).map(([key, value]) => {
      if (SCHEMA_MAPS.has(key) && isPlainObject(value)) {
        return [key, Object.fromEntries(Object.entries(value).map(([field, child]) => [field, visit(child)]))];
      }
      if (SCHEMA_CHILDREN.has(key)) return [key, Array.isArray(value) ? value.map(visit) : visit(value)];
      return [key, value];
    }));
  }

  const source = { ...schema };
  if (Object.keys(remaining).length) source.$defs = remaining;
  else delete source.$defs;
  const result = visit(source) as Record<string, unknown>;
  return safe && replaced ? result : schema;
}
