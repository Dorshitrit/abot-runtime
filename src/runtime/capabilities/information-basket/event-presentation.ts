import type { ToolEventPresentation } from "../../../capabilities/tool-types.js";

/** Display names, counts and read coverage only; content remains solely in tool evidence. */
export const INFORMATION_BASKET_EVENT_PRESENTATION: ToolEventPresentation = {
  metadata: {
    basketAction: { param: "action", kind: "string" },
    basketSourceId: { param: "sourceId", kind: "string" },
  },
  resultMetadata: {
    basketSearchStatus: { path: "content", jsonPath: "status", kind: "preview" },
    documentName: { path: "content", jsonPath: "displayName", kind: "preview" },
    basketReadStartChar: { path: "content", jsonPath: "startChar", kind: "number" },
    basketReadEndChar: { path: "content", jsonPath: "endChar", kind: "number" },
    basketReadTotalCharacters: { path: "content", jsonPath: "totalCharacters", kind: "number" },
    documentName1: { path: "content", jsonPath: "sources.0.displayName", kind: "preview" },
    documentName2: { path: "content", jsonPath: "sources.1.displayName", kind: "preview" },
    documentName3: { path: "content", jsonPath: "sources.2.displayName", kind: "preview" },
    documentName4: { path: "content", jsonPath: "sources.3.displayName", kind: "preview" },
    documentName5: { path: "content", jsonPath: "sources.4.displayName", kind: "preview" },
    omittedDocumentCount: { path: "content", jsonPath: "omittedCount", kind: "number" },
  },
};
