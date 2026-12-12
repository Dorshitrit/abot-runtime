import type { ModelGatewayFormat } from "../types.js";
import { inlineSchemaDefinition } from "./inline-schema-definition.js";
import {
  projectAnthropicStrictSchema,
  type AnthropicRemovedConstraint,
  type AnthropicStrictSchemaObstacle,
} from "./anthropic-strict-schema.js";
import {
  isModelGatewayJsonSchemaFormat,
  isPlainObject,
  rejectMisplacedProjectionMetadata,
} from "./format-contract.js";

const ANTHROPIC_GENERIC_SCHEMA_NAME = "runtime_structured_output";
const ANTHROPIC_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Whether the provider enforces the tool's schema. An enforced tool sends a
 * copy without the array bound the provider rejects; an unenforced one sends
 * the schema unchanged. The runtime parser validates the original either way.
 */
export type AnthropicToolEnforcement = Readonly<
  | { strict: true; removedConstraints: readonly AnthropicRemovedConstraint[] }
  | { strict: false; reason: "not_requested" | "withheld" | AnthropicStrictSchemaObstacle }
>;

/**
 * `tool` carries the schema as the input of one declared tool. `json_output`
 * carries one offered subset of it as the enforced response format, so the
 * provider guarantees a JSON response even on models that cannot be forced to
 * call a tool; `subsetIndex` names the subset sent. `instruction` is prose
 * only. The runtime parser validates all three.
 *
 * Enforcement is decided from the provider's documented limits. A limit that
 * cannot be computed before the request (compiled grammar size, live-observed
 * on a mid-sized decision schema) can still refuse an enforced tool, so the
 * adapter resends such a request unenforced and withholds enforcement after.
 */
export type AnthropicFormatProjection = Readonly<
  | { transport: "text" }
  | { transport: "tool"; toolName: string; description?: string; schema: Record<string, unknown>;
      enforcement: AnthropicToolEnforcement; instructions: readonly string[] }
  | { transport: "json_output"; schema: Record<string, unknown>; subsetIndex: number;
      removedConstraints: readonly AnthropicRemovedConstraint[]; instructions: readonly string[] }
  | { transport: "instruction"; instructions: readonly string[] }
>;

export type AnthropicFormatProjectionOptions = Readonly<{
  /** False withholds enforcement from every tool and response, whatever the format requests. */
  strictTools?: boolean;
  /** True for a response schema the provider already refused to enforce; that subset is passed over. */
  isRefusedResponseSchema?: (schema: Record<string, unknown>) => boolean;
}>;

type StrictRequest = "not_requested" | "withheld" | "requested";

const JSON_OBJECT_INSTRUCTION =
  "Return exactly one JSON object and nothing else. Do not add prose or code fences.";
// A schema carried as prose may have any root type, so its wording must not presume an object.
const JSON_SCHEMA_VALUE_INSTRUCTION =
  "Return exactly one JSON value that matches the schema and nothing else. Do not add prose or code fences.";

function toolInstruction(toolName: string): string {
  return `Return the result only by calling the ${toolName} tool exactly once. Do not answer in text.`;
}

function schemaInstruction(schemaName: string, schema: Record<string, unknown>): string {
  return [
    `The required response contract is the JSON Schema named ${JSON.stringify(schemaName)} below.`,
    JSON_SCHEMA_VALUE_INSTRUCTION,
    `JSON Schema: ${JSON.stringify(schema)}`,
  ].join("\n");
}

/** A tool's input must be a JSON object. */
function canCarrySchemaAsToolInput(schema: Record<string, unknown>): boolean {
  return schema.type === "object";
}

function resolveToolEnforcement(
  schema: Record<string, unknown>, strictRequest: StrictRequest, inlineableDefinition?: string,
): Readonly<{ schema: Record<string, unknown>; enforcement: AnthropicToolEnforcement }> {
  if (strictRequest !== "requested") return { schema, enforcement: { strict: false, reason: strictRequest } };
  const projection = projectAnthropicStrictSchema(inlineSchemaDefinition(schema, inlineableDefinition));
  if (!projection.enforceable) return { schema, enforcement: { strict: false, reason: projection.obstacle } };
  return { schema: projection.schema, enforcement: { strict: true, removedConstraints: projection.removedConstraints } };
}

function projectSchema(
  requestedName: string, schema: Record<string, unknown>, strictRequest: StrictRequest,
  description?: string, inlineableDefinition?: string,
): AnthropicFormatProjection {
  if (!canCarrySchemaAsToolInput(schema)) {
    return { transport: "instruction", instructions: Object.freeze([schemaInstruction(requestedName, schema)]) };
  }
  const toolName = ANTHROPIC_TOOL_NAME_PATTERN.test(requestedName) ? requestedName : ANTHROPIC_GENERIC_SCHEMA_NAME;
  return { transport: "tool", toolName, ...resolveToolEnforcement(schema, strictRequest, inlineableDefinition),
    ...(description === undefined ? {} : { description }),
    instructions: Object.freeze([toolInstruction(toolName)]) };
}

function resolveStrictRequest(strict: boolean | undefined, options: AnthropicFormatProjectionOptions): StrictRequest {
  if (strict !== true) return "not_requested";
  return options.strictTools === false ? "withheld" : "requested";
}

/**
 * The first offered subset that fits the documented limits, once the
 * unsupported bounds are removed, goes out as the enforced response format.
 * When none fits, the format keeps the tool carrier, as any other format.
 */
function projectEnforcedJsonOutput(
  subsets: unknown, options: AnthropicFormatProjectionOptions,
): AnthropicFormatProjection | undefined {
  if (!Array.isArray(subsets) || options.strictTools === false) return undefined;
  for (const [subsetIndex, subset] of subsets.entries()) {
    if (!isPlainObject(subset) || !canCarrySchemaAsToolInput(subset)) continue;
    const projection = projectAnthropicStrictSchema(subset, { removeUnsupportedBounds: true });
    if (!projection.enforceable || options.isRefusedResponseSchema?.(projection.schema)) continue;
    return { transport: "json_output", schema: projection.schema, subsetIndex,
      removedConstraints: projection.removedConstraints, instructions: Object.freeze([JSON_OBJECT_INSTRUCTION]) };
  }
  return undefined;
}

function jsonObjectProjection(): AnthropicFormatProjection {
  return { transport: "instruction", instructions: Object.freeze([JSON_OBJECT_INSTRUCTION]) };
}

export function projectAnthropicFormat(
  format: ModelGatewayFormat | undefined, options: AnthropicFormatProjectionOptions = {},
): AnthropicFormatProjection {
  if (format === "json") return jsonObjectProjection();
  if (!isPlainObject(format)) return { transport: "text" };
  if (isModelGatewayJsonSchemaFormat(format)) {
    return projectEnforcedJsonOutput(format.enforceableSubsets, options)
      ?? projectSchema(format.name, format.schema, resolveStrictRequest(format.strict, options),
        format.description, format.inlineableDefinition);
  }
  rejectMisplacedProjectionMetadata(format);
  if (format.type === "text") return { transport: "text" };
  if (format.type === "json_object") return jsonObjectProjection();
  return projectSchema(ANTHROPIC_GENERIC_SCHEMA_NAME, format, "not_requested");
}
