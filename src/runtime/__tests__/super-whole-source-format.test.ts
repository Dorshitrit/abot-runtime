import { expect, test } from "vitest";
import { parseSuperWholeSourceOutput, SUPER_WHOLE_SOURCE_FORMAT } from "../context/super-compaction/whole-source-format.js";
import { resolveModelOutputFailure } from "../model/invalid-output-failure.js";

test("requires both fields and normalizes only their outer whitespace", () => {
  expect(SUPER_WHOLE_SOURCE_FORMAT).toMatchObject({
    type: "json_schema", strict: true, calibrationInstructions: "omit",
    schema: { required: ["digest", "continuation"], additionalProperties: false },
  });
  const output = { digest: "  Fact.\n  Qualifier.\n", continuation: " Prior work stays open. " };
  expect(parseSuperWholeSourceOutput(JSON.stringify(output))).toEqual({
    digest: "Fact.\n  Qualifier.", continuation: "Prior work stays open.",
  });
});

test.each([
  ["invalid JSON", "context_compaction_output_not_json", "$"],
  ["null", "context_compaction_output_shape_invalid", "$"],
  ["[]", "context_compaction_output_shape_invalid", "$"],
  ['{"digest":"x"}', "context_compaction_output_shape_invalid", "$"],
  ['{"digest":"x","continuation":"y","extra":true}', "context_compaction_output_shape_invalid", "$"],
  ['{"digest":{},"continuation":"y"}', "context_compaction_output_shape_invalid", "$.digest"],
  ['{"digest":"x","continuation":"    "}', "context_compaction_output_shape_invalid", "$.continuation"],
])("reports unusable output at its owning step: %s", (text, code, path) => {
  let failure;
  try {
    parseSuperWholeSourceOutput(text);
  } catch (error) {
    failure = resolveModelOutputFailure(error);
  }
  expect(failure).toMatchObject({
    code: "invalid_super_compaction_whole_source_output",
    modelStep: "super.compact.whole_source",
    validationStage: "super_compaction_whole_source",
    issues: [{ code, path }], repairAttempts: 0,
  });
});
