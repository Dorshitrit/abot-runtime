import type { ModelGatewayJsonSchemaFormat } from "../../../model-gateway/types.js";
import { MODEL_STEPS } from "../../../shared/model-steps.js";
import { StructuredModelInvalidOutputError } from "../../model/invoke-structured-step.js";

export const SUPER_WHOLE_SOURCE_FORMAT: ModelGatewayJsonSchemaFormat = Object.freeze({
  type: "json_schema",
  name: "super_compaction_whole_source",
  strict: true,
  calibrationInstructions: "omit",
  schema: {
    type: "object",
    properties: {
      digest: { type: "string" },
      continuation: { type: "string" },
    },
    required: ["digest", "continuation"],
    additionalProperties: false,
  },
});

export function parseSuperWholeSourceOutput(text: string): Readonly<{ digest: string; continuation: string }> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw invalidOutput("context_compaction_output_not_json", "$", "Expected one JSON object.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 2 ||
      !("digest" in value) || !("continuation" in value)) {
    throw invalidOutput("context_compaction_output_shape_invalid", "$", "Expected exactly digest and continuation.");
  }
  if (typeof value.digest !== "string" || !value.digest.trim()) {
    throw invalidOutput("context_compaction_output_shape_invalid", "$.digest", "Expected a nonempty digest.");
  }
  if (typeof value.continuation !== "string" || !value.continuation.trim()) {
    throw invalidOutput("context_compaction_output_shape_invalid", "$.continuation", "Expected a nonempty continuation.");
  }
  return Object.freeze({ digest: value.digest.trim(), continuation: value.continuation.trim() });
}

function invalidOutput(code: string, path: string, message: string): StructuredModelInvalidOutputError {
  return new StructuredModelInvalidOutputError(
    "invalid_super_compaction_whole_source_output",
    MODEL_STEPS.SUPER_COMPACTION_WHOLE_SOURCE,
    {
      validationStage: "super_compaction_whole_source",
      issues: [{ code, path, message }],
      repairAttempts: 0,
      repeatedInvalidOutput: false,
    },
  );
}
