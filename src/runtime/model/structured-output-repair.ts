import type {
  ModelGatewayJsonSchemaFormat,
  ModelStructuredOutputRepair,
} from "../../model-gateway/types.js";
import { validateJsonSchemaValue } from "./json-schema-value.js";
import { inlineSchemaDefinition } from "../../model-gateway/structured-output/inline-schema-definition.js";

/**
 * Classifies an already rejected, complete output. This is not acceptance:
 * unknown schema constraints and domain decisions stay with the owning parser.
 */
export function resolveStructuredOutputRepair(
  text: string,
  format: ModelGatewayJsonSchemaFormat,
): ModelStructuredOutputRepair | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch {
    return "json_schema_violation";
  }
  if (validateJsonSchemaValue(inlineSchemaDefinition(format.schema, format.inlineableDefinition), decoded)) {
    return "json_schema_violation";
  }
  return undefined;
}
