import type { ToolNormalInvocationContract } from "../../../capabilities/tool-types.js";

export const codeModeContract = {
  version: 1,
  operations: [{
    operationId: "run_code_mode",
    summary: "Run a script with the selected reads and return the fields needed for the task.",
    input: {
      type: "object",
      properties: {
        script: {
          type: "string", minLength: 1, maxLength: 8192,
          description: 'Write 1 to 8 assignments, each to a fresh variable, then a final return. Use result = call("exact.operation-id", {"exact-control": value}) with the selected input schema. Omit unused optional keys. Use True and False for booleans. JSON null is invalid in a script. Use brackets with a string key or nonnegative list index to pass earlier fields into later calls. Return a result, field, list or dict of selected fields.',
        },
      },
      additionalProperties: false,
      required: ["script"],
    },
    effect: "read_only",
    approval: "request_policy",
  }],
} as const satisfies ToolNormalInvocationContract;
