import type { ToolEventPresentation } from "../../../capabilities/tool-types.js";

// Installed providers and saved sessions can still use the inspection contracts.
const displayTarget = { param: "path", kind: "string" } as const;
const outputPreview = { path: "content", kind: "preview" } as const;
const outputTruncated = { path: "data.truncation.output.truncated", kind: "boolean" } as const;

export const inspectionDisplays = {
  inspect_project: {
    metadata: {
      displayTarget,
      depth: { param: "depth", kind: "number" },
      maxEntries: { param: "maxEntries", kind: "number" },
    },
    resultMetadata: {
      outputPreview,
      outputTruncated,
      depth: { path: "data.depth", kind: "number" },
      maxEntries: { path: "data.maxEntries", kind: "number" },
      sourceTruncated: { path: "data.truncation.tree", kind: "boolean" },
      hasMore: { path: "data.pagination.hasMore", kind: "boolean" },
    },
  },
  inspect_json: {
    metadata: { displayTarget, maxDepth: { param: "maxDepth", kind: "number" } },
    resultMetadata: {
      outputPreview,
      outputTruncated,
      maxDepth: { path: "data.maxDepth", kind: "number" },
      syntaxValid: { path: "data.syntaxValid", kind: "boolean" },
    },
  },
  inspect_code_outline: {
    metadata: { displayTarget, maxSymbols: { param: "maxSymbols", kind: "number" } },
    resultMetadata: {
      outputPreview,
      outputTruncated,
      lineCount: { path: "data.lineCount", kind: "number" },
      returnedItemCount: { path: "data.truncation.returnedSymbols", kind: "number" },
      totalItemCount: { path: "data.truncation.totalSymbols", kind: "number" },
      sourceTruncated: { path: "data.truncation.symbolsTruncated", kind: "boolean" },
      importsTruncated: { path: "data.truncation.importsTruncated", kind: "boolean" },
    },
  },
} as const satisfies Record<string, ToolEventPresentation>;
