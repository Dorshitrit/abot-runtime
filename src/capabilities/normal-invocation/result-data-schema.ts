import { hasExactKeys, isPlainObject } from "./contract-fields.js";
import { TOOL_INPUT_DESCRIPTION_MAX_LENGTH } from "./input-documentation.js";

const MAX_SCHEMA_BYTES = 8 * 1024;
const MAX_SCHEMA_NODES = 256;
const MAX_SCHEMA_DEPTH = 16;

/** JSON Schema documentation for the successful result's data field. */
export type ToolResultDataSchema = Readonly<{ description?: string }> & (
  | Readonly<{ type: "string" | "number" | "integer" | "boolean" | "null" }>
  | Readonly<{ type: "array"; items: ToolResultDataSchema }>
  | Readonly<{
      type: "object";
      properties: Readonly<Record<string, ToolResultDataSchema>>;
      required?: readonly string[];
    }>
  | Readonly<{ anyOf: readonly ToolResultDataSchema[] }>
);

/** Both manifest and native operation registration take an immutable copy. */
export function parseOptionalResultDataSchema(value: unknown, path: string): { resultDataSchema?: ToolResultDataSchema } {
  if (value === undefined) return {};
  let nodes = 0;
  function parse(node: unknown, location: string, depth: number): ToolResultDataSchema {
    if (++nodes > MAX_SCHEMA_NODES || depth > MAX_SCHEMA_DEPTH) throw new Error(`${path} is too complex`);
    if (!isPlainObject(node)) throw new Error(`${location} must be a schema object`);
    if (node.description !== undefined && (typeof node.description !== "string" ||
      !node.description.trim() || node.description.length > TOOL_INPUT_DESCRIPTION_MAX_LENGTH)) {
      throw new Error(`${location}.description must be non-empty text of at most ${TOOL_INPUT_DESCRIPTION_MAX_LENGTH} characters`);
    }
    const docs = typeof node.description === "string" ? { description: node.description.trim() } : {};
    if (hasExactKeys(node, ["anyOf"], ["description"]) && Array.isArray(node.anyOf) && node.anyOf.length) {
      const anyOf = node.anyOf.map((item, index) => parse(item, `${location}.anyOf[${index}]`, depth + 1));
      return Object.freeze({ anyOf: Object.freeze(anyOf), ...docs });
    }
    if (node.type === "object" && hasExactKeys(node, ["type", "properties"], ["required", "description"]) && isPlainObject(node.properties)) {
      const entries = Object.entries(node.properties).map(([key, item]) =>
        [key, parse(item, `${location}.properties.${key}`, depth + 1)] as const);
      const properties = Object.freeze(Object.fromEntries(entries));
      const required = node.required;
      if (required !== undefined && (!Array.isArray(required) || new Set(required).size !== required.length ||
        required.some(key => typeof key !== "string" || !Object.hasOwn(properties, key)))) {
        throw new Error(`${location}.required must list distinct declared properties`);
      }
      return Object.freeze({ type: "object", properties, ...(required ? { required: Object.freeze([...required]) } : {}), ...docs });
    }
    if (node.type === "array" && hasExactKeys(node, ["type", "items"], ["description"])) {
      return Object.freeze({ type: "array", items: parse(node.items, `${location}.items`, depth + 1), ...docs });
    }
    if (hasExactKeys(node, ["type"], ["description"]) && (node.type === "string" || node.type === "integer" ||
      node.type === "number" || node.type === "boolean" || node.type === "null")) {
      return Object.freeze({ type: node.type, ...docs });
    }
    throw new Error(`${location} must declare a supported data type or a non-empty anyOf`);
  }
  const resultDataSchema = parse(value, path, 0);
  if (Buffer.byteLength(JSON.stringify(resultDataSchema), "utf8") > MAX_SCHEMA_BYTES) {
    throw new Error(`${path} must serialize to at most ${MAX_SCHEMA_BYTES} UTF-8 bytes`);
  }
  return { resultDataSchema };
}
