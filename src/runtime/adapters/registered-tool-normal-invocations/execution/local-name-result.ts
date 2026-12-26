import { LOCAL_NAME_SEARCH_PROTOCOL, localNameSearchResult } from "../../../../capabilities/local-name-search.js";
import type { ToolExecutionResult } from "../../../../capabilities/tool-types.js";

/** Only the names page crosses this protocol boundary, including for external sources. */
export function projectLocalNameResult(result: ToolExecutionResult): ToolExecutionResult {
  if (result.ok) {
    try {
      const page: unknown = JSON.parse(result.content);
      if (page && typeof page === "object" && "matches" in page && Array.isArray(page.matches) &&
          page.matches.every(name => typeof name === "string" && name.trim()) &&
          "truncated" in page && typeof page.truncated === "boolean") {
        const bounded = localNameSearchResult(page.matches, page.truncated);
        return { tool: result.tool, ...bounded, data: { ...bounded.data, resultProtocol: LOCAL_NAME_SEARCH_PROTOCOL } };
      }
    } catch { /* A malformed response is not evidence of an empty source. */ }
  }
  const message = "Local name search incomplete. This source may contain other matches.";
  return {
    tool: result.tool, ok: false, content: message, error: message,
    errorCode: "source_lookup_incomplete", data: { resultProtocol: LOCAL_NAME_SEARCH_PROTOCOL },
    ...(result.interruption ? { interruption: result.interruption } : {}),
  };
}
