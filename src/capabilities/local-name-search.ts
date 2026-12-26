import type { ToolImplementationOutput } from "./tool-types.js";

export const LOCAL_NAME_SEARCH_PROTOCOL = "local_name_search_v1" as const;
export const LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH = 120;
export const LOCAL_NAME_SEARCH_LIMIT = 8;
const MAX_RESULT_CHARS = 2400;

export function localNameSearchTerms(query: string): string[] {
  const text = query.trim();
  if (!text) return [];
  const words = text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  return [...new Set([text, ...words.filter(word => word.length >= 3)])];
}

/** A names page never looked inside the items, so an empty one says so where the result is read. */
const EMPTY_NAMES_PAGE_SCOPE = "Names only. Item contents were not searched. " +
  "Before concluding that the information is missing, use another tool to search contents or list the items.";

/** Keep complete names only. A partial list must never imply an exhaustive miss. */
export function localNameSearchResult(names: readonly string[], truncated: boolean): ToolImplementationOutput {
  const matches: string[] = [];
  for (const name of names) {
    if (matches.length === LOCAL_NAME_SEARCH_LIMIT ||
        JSON.stringify({ matches: [...matches, name], truncated: false }).length > MAX_RESULT_CHARS) {
      truncated = true;
      break;
    }
    matches.push(name);
  }
  const completeMiss = matches.length === 0 && !truncated;
  return {
    ok: true,
    content: JSON.stringify({ matches, truncated, ...(completeMiss ? { scope: EMPTY_NAMES_PAGE_SCOPE } : {}) }),
    data: { itemCount: matches.length },
  };
}
