import { isPlainObject } from "./format-contract.js";

/** Documented grammar limits of the Messages API for an enforced tool schema. */
const MAX_UNION_PARAMETERS = 16;
const MAX_OPTIONAL_PARAMETERS = 24;
const MAX_ENFORCEABLE_MIN_ITEMS = 1;
/** The provider rejects this array bound (live-verified); the runtime parser enforces it instead. */
const REMOVED_ARRAY_BOUND = "maxItems";
/** Keywords the grammar cannot express. A schema that uses one is sent without enforcement. */
const UNENFORCEABLE_KEYWORDS: readonly string[] = [
  "oneOf", "allOf", "not", "if", "then", "else", "patternProperties", "propertyNames",
  "dependentSchemas", "dependentRequired", "unevaluatedProperties", "unevaluatedItems",
  "contains", "prefixItems", "$ref", "$dynamicRef",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf",
  "uniqueItems", "minProperties", "maxProperties",
];
/** Bounds the structured-outputs documentation lists as unsupported; a removal leaves them to the parser. */
const UNSUPPORTED_BOUND_KEYWORDS: ReadonlySet<string> = new Set([
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength",
]);
/** Documented as supported: local `$defs` references. */
const LOCAL_REFERENCE_KEYWORD = "$ref";
const UNENFORCEABLE_WITHOUT_BOUNDS: readonly string[] = UNENFORCEABLE_KEYWORDS.filter(
  (keyword) => keyword !== LOCAL_REFERENCE_KEYWORD && !UNSUPPORTED_BOUND_KEYWORDS.has(keyword),
);

export type AnthropicStrictSchemaOptions = Readonly<{
  /**
   * Removes every documented-unsupported bound and accepts local `$ref`
   * instead of withholding enforcement. Only for a caller that requires the
   * response enforced; tool schemas keep the narrower projection.
   */
  removeUnsupportedBounds?: true;
}>;
const SCHEMA_MAP_KEYWORDS: ReadonlySet<string> = new Set(["properties", "$defs", "definitions"]);
const SCHEMA_VALUE_KEYWORDS: ReadonlySet<string> = new Set(["items", "additionalProperties"]);

export type AnthropicStrictSchemaObstacle =
  | "unenforceable_keyword"
  | "open_object"
  | "array_bound"
  | "complex_enum_value"
  | "union_parameter_limit"
  | "optional_parameter_limit";

export type AnthropicRemovedConstraint = Readonly<{ keyword: string; path: string }>;

export type AnthropicStrictSchemaProjection = Readonly<
  | { enforceable: true; schema: Record<string, unknown>; removedConstraints: readonly AnthropicRemovedConstraint[] }
  | { enforceable: false; obstacle: AnthropicStrictSchemaObstacle }
>;

type Measurement = {
  removeUnsupportedBounds: boolean;
  unionParameters: number;
  optionalParameters: number;
  obstacle?: AnthropicStrictSchemaObstacle;
  removedConstraints: AnthropicRemovedConstraint[];
};

function appendSchemaPointer(path: string, segment: string): string {
  return `${path}/${segment.replace(/~/g, "~0").replace(/\//g, "~1")}`;
}

function describesObject(node: Record<string, unknown>): boolean {
  if (isPlainObject(node.properties)) return true;
  return node.type === "object" || (Array.isArray(node.type) && node.type.includes("object"));
}

function isOpenObject(node: Record<string, unknown>): boolean {
  return describesObject(node) && node.additionalProperties !== false;
}

function isUnenforceableMinItems(value: unknown): boolean {
  return typeof value === "number" && value > MAX_ENFORCEABLE_MIN_ITEMS;
}

function hasUnenforceableArrayBound(node: Record<string, unknown>, removeUnsupportedBounds: boolean): boolean {
  if (Array.isArray(node.items)) return true;
  return !removeUnsupportedBounds && isUnenforceableMinItems(node.minItems);
}

function isRemovedBound(keyword: string, value: unknown, removeUnsupportedBounds: boolean): boolean {
  if (keyword === REMOVED_ARRAY_BOUND) return true;
  if (!removeUnsupportedBounds) return false;
  return UNSUPPORTED_BOUND_KEYWORDS.has(keyword) || (keyword === "minItems" && isUnenforceableMinItems(value));
}

/** Only a reference into this schema's own definitions is supported. */
function hasExternalReference(node: Record<string, unknown>): boolean {
  const reference = node[LOCAL_REFERENCE_KEYWORD];
  return reference !== undefined && (typeof reference !== "string" || !reference.startsWith("#/"));
}

function hasComplexEnumValue(node: Record<string, unknown>): boolean {
  const values = [...(Array.isArray(node.enum) ? node.enum : []), ...(Object.hasOwn(node, "const") ? [node.const] : [])];
  return values.some((value) => value !== null && typeof value === "object");
}

function findNodeObstacle(
  node: Record<string, unknown>, removeUnsupportedBounds: boolean,
): AnthropicStrictSchemaObstacle | undefined {
  const unenforceable = removeUnsupportedBounds ? UNENFORCEABLE_WITHOUT_BOUNDS : UNENFORCEABLE_KEYWORDS;
  if (unenforceable.some((keyword) => Object.hasOwn(node, keyword))) return "unenforceable_keyword";
  if (removeUnsupportedBounds && hasExternalReference(node)) return "unenforceable_keyword";
  if (isOpenObject(node)) return "open_object";
  if (hasUnenforceableArrayBound(node, removeUnsupportedBounds)) return "array_bound";
  return hasComplexEnumValue(node) ? "complex_enum_value" : undefined;
}

function isUnionParameter(node: Record<string, unknown>): boolean {
  return Array.isArray(node.anyOf) || Array.isArray(node.type);
}

function countOptionalProperties(node: Record<string, unknown>): number {
  if (!isPlainObject(node.properties)) return 0;
  const required = new Set(Array.isArray(node.required) ? node.required : []);
  return Object.keys(node.properties).filter((name) => !required.has(name)).length;
}

/** Sub-schemas only: property names and enum, const or default values are data, not keywords. */
function projectKeywordValue(keyword: string, value: unknown, path: string, measurement: Measurement): unknown {
  if (SCHEMA_MAP_KEYWORDS.has(keyword) && isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(
      ([name, schema]) => [name, projectNode(schema, appendSchemaPointer(path, name), measurement)],
    ));
  }
  if (keyword === "anyOf" && Array.isArray(value)) {
    return value.map((schema, index) => projectNode(schema, appendSchemaPointer(path, String(index)), measurement));
  }
  return SCHEMA_VALUE_KEYWORDS.has(keyword) ? projectNode(value, path, measurement) : value;
}

function projectNode(node: unknown, path: string, measurement: Measurement): unknown {
  if (measurement.obstacle || !isPlainObject(node)) return node;
  measurement.obstacle = findNodeObstacle(node, measurement.removeUnsupportedBounds);
  if (measurement.obstacle) return node;
  if (isUnionParameter(node)) measurement.unionParameters += 1;
  measurement.optionalParameters += countOptionalProperties(node);
  const projected: Record<string, unknown> = {};
  for (const [keyword, value] of Object.entries(node)) {
    const keywordPath = appendSchemaPointer(path, keyword);
    if (isRemovedBound(keyword, value, measurement.removeUnsupportedBounds)) {
      measurement.removedConstraints.push({ keyword, path: keywordPath });
      continue;
    }
    projected[keyword] = projectKeywordValue(keyword, value, keywordPath, measurement);
  }
  return projected;
}

/**
 * Decides, before any request, whether the provider's documented limits let it
 * enforce this schema, and returns the copy to send. The original is never
 * changed: the runtime parser keeps validating it in full, including every
 * bound removed here.
 */
export function projectAnthropicStrictSchema(
  schema: Record<string, unknown>, options: AnthropicStrictSchemaOptions = {},
): AnthropicStrictSchemaProjection {
  const measurement: Measurement = {
    removeUnsupportedBounds: options.removeUnsupportedBounds === true,
    unionParameters: 0, optionalParameters: 0, removedConstraints: [],
  };
  const projected = projectNode(schema, "", measurement) as Record<string, unknown>;
  if (measurement.obstacle) return { enforceable: false, obstacle: measurement.obstacle };
  if (measurement.unionParameters > MAX_UNION_PARAMETERS) return { enforceable: false, obstacle: "union_parameter_limit" };
  if (measurement.optionalParameters > MAX_OPTIONAL_PARAMETERS) return { enforceable: false, obstacle: "optional_parameter_limit" };
  return { enforceable: true, schema: projected, removedConstraints: Object.freeze(measurement.removedConstraints) };
}
