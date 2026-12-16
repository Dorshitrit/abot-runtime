import type {
  ModelGatewayFormat,
  ModelGatewayJsonSchemaFormat,
} from "../types.js";
import {
  isModelGatewayJsonSchemaFormat,
  isPlainObject,
  rejectMisplacedProjectionMetadata,
} from "./format-contract.js";

const OPENAI_GENERIC_SCHEMA_NAME = "runtime_structured_output";
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const SCHEMA_CHILDREN = new Set([
  "items", "prefixItems", "additionalItems", "contains", "additionalProperties", "propertyNames",
  "anyOf", "oneOf", "allOf", "not", "if", "then", "else", "unevaluatedItems", "unevaluatedProperties", "contentSchema",
]);

export type OpenAISchemaProjectionDiagnostic = Readonly<{
  action: "schema_instruction_injected";
  schemaName: string;
  reason: "openai_root_union_unsupported";
  instructionCharacterCount: number;
} | {
  action: "removed";
  schemaName: string;
  reason: "openai_unsupported_schema_constraint";
  keyword: "uniqueItems";
  path: string;
}>;

export type OpenAIFormatProjection = Readonly<{
  format: Record<string, unknown> | undefined;
  instructions: readonly string[];
  diagnostics: readonly OpenAISchemaProjectionDiagnostic[];
}>;

function hasUnsupportedRootUnion(schema: Record<string, unknown>): boolean {
  return (
    Array.isArray(schema.oneOf) ||
    Array.isArray(schema.anyOf) ||
    Array.isArray(schema.allOf)
  );
}

function emptyProjection(
  format: Record<string, unknown> | undefined,
): OpenAIFormatProjection {
  return {
    format,
    instructions: Object.freeze([]),
    diagnostics: Object.freeze([]),
  };
}

function appendPointer(path: string, name: string): string {
  return path + "/" + name.replace(/~/g, "~0").replace(/\//g, "~1");
}

// OpenAI rejects uniqueItems even when counting input tokens. Keep the canonical
// schema for local validation and only visit sub-schemas, never names or literal data.
function projectJsonSchemaFormat(format: ModelGatewayJsonSchemaFormat): OpenAIFormatProjection {
  const diagnostics: OpenAISchemaProjectionDiagnostic[] = [];

  function visit(node: unknown, path: string): unknown {
    if (!isPlainObject(node)) return node;
    if (Object.hasOwn(node, "uniqueItems")) {
      diagnostics.push({
        action: "removed", schemaName: format.name, reason: "openai_unsupported_schema_constraint",
        keyword: "uniqueItems", path: path + "/uniqueItems",
      });
    }
    const { uniqueItems: _unsupported, ...projected } = node;
    for (const [keyword, value] of Object.entries(projected)) {
      projected[keyword] = projectValue(keyword, value, path + "/" + keyword);
    }
    return projected;
  }

  function projectValue(keyword: string, value: unknown, path: string): unknown {
    if (SCHEMA_MAPS.has(keyword) && isPlainObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([name, child]) => [name, visit(child, appendPointer(path, name))]));
    }
    if (!SCHEMA_CHILDREN.has(keyword)) return value;
    if (Array.isArray(value)) return value.map((child, index) => visit(child, path + "/" + index));
    return visit(value, path);
  }

  return {
    format: {
      type: "json_schema",
      name: format.name,
      schema: visit(format.schema, ""),
      ...(format.description === undefined ? {} : { description: format.description }),
      ...(format.strict === undefined ? {} : { strict: format.strict }),
    },
    instructions: Object.freeze([]),
    diagnostics: Object.freeze(diagnostics),
  };
}

function rootUnionFallback(
  schemaName: string,
  schema: Record<string, unknown>,
): OpenAIFormatProjection {
  const instruction = [
    `The required response contract is the JSON Schema named ${JSON.stringify(schemaName)} below.`,
    "The provider is using JSON mode because the schema has a root union.",
    "Return exactly one JSON object matching exactly one schema variant.",
    "Use only fields declared by that selected variant. Do not rename fields or add wrapper, discriminator, response, or schema metadata fields unless the selected variant explicitly declares them.",
    `JSON Schema: ${JSON.stringify(schema)}`,
  ].join("\n");
  return {
    format: { type: "json_object" },
    instructions: Object.freeze([instruction]),
    diagnostics: Object.freeze([
      {
        action: "schema_instruction_injected",
        schemaName,
        reason: "openai_root_union_unsupported",
        instructionCharacterCount: instruction.length,
      },
    ]),
  };
}

export function projectOpenAIResponsesFormat(
  format: ModelGatewayFormat | undefined,
): OpenAIFormatProjection {
  if (format === "json") {
    return emptyProjection({ type: "json_object" });
  }
  if (!isPlainObject(format)) {
    return emptyProjection(undefined);
  }
  const requestsPlainTextOutput = format.type === "text";
  if (requestsPlainTextOutput) {
    rejectMisplacedProjectionMetadata(format);
    return emptyProjection(undefined);
  }
  if (isModelGatewayJsonSchemaFormat(format)) {
    return hasUnsupportedRootUnion(format.schema)
      ? rootUnionFallback(format.name, format.schema)
      : projectJsonSchemaFormat(format);
  }
  if (format.type === "json_object") {
    rejectMisplacedProjectionMetadata(format);
    return emptyProjection({ type: "json_object" });
  }

  rejectMisplacedProjectionMetadata(format);
  if (hasUnsupportedRootUnion(format)) {
    return rootUnionFallback(OPENAI_GENERIC_SCHEMA_NAME, format);
  }
  return projectJsonSchemaFormat({
    type: "json_schema",
    name: OPENAI_GENERIC_SCHEMA_NAME,
    schema: format,
  });
}

export function toOpenAIResponsesTextFormat(
  format: ModelGatewayFormat | undefined,
): Record<string, unknown> | undefined {
  return projectOpenAIResponsesFormat(format).format;
}
