import type { ToolNormalInvocationInput } from "../../../capabilities/tool-types.js";

/** Optional path or attachment input from a separately installed document provider. */
export const documentInput = {
  type: "object", additionalProperties: false, required: [],
  properties: {
    source: { type: "string", minLength: 1, maxLength: 4096 },
    source_mode: { type: "string", enum: ["source", "working_path"] },
    path: { type: "string", minLength: 1, maxLength: 4096 },
    start_char: { type: "integer", minimum: 0, maximum: 10_000_000 },
    max_chars: { type: "integer", minimum: 1000, maximum: 40_000 },
  },
} as const satisfies ToolNormalInvocationInput;
