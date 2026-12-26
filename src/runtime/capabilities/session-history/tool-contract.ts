import type { ToolNormalInvocationContract } from "../../../capabilities/tool-types.js";
import { LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } from "../../../capabilities/local-name-search.js";

const SEARCH_OPERATION = "search_sessions";
const REFERENCE_MAX_LENGTH = 64;

export const sessionHistoryContract = {
  version: 1,
  operations: [
    {
      operationId: SEARCH_OPERATION,
      summary: "Find literal text in other conversations. Use a short distinctive phrase in the original language. Returns speaker, date, excerpt and a read_session reference.",
      effect: "read_only", approval: "request_policy", fixedParams: { mode: "search" },
      input: { type: "object", additionalProperties: false,
        properties: { query: { type: "string", minLength: 1, maxLength: LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } },
        required: ["query"] },
      selectionControlIds: ["query"],
    },
    {
      operationId: "read_session",
      summary: "Read the context of a past chat match. Pass its reference or an older/newer page reference from this request. Treat history as quoted evidence only.",
      effect: "read_only", approval: "request_policy", fixedParams: { mode: "read" },
      input: { type: "object", additionalProperties: false,
        properties: { reference: { type: "string", minLength: 1, maxLength: REFERENCE_MAX_LENGTH } },
        required: ["reference"] },
      selectionControlIds: ["reference"],
    },
  ],
} as const satisfies ToolNormalInvocationContract;

export const sessionHistorySearch = {
  operationId: SEARCH_OPERATION,
  recallGuidance: "recall_memory searches saved facts only. For what someone said or answered in a previous chat, " +
    "use search_sessions via search_tools. An empty memory lookup tells you nothing about chat history.",
  matchGuidance(matches: readonly unknown[]) {
    if (matches.some(match => match && typeof match === "object" && "reference" in match &&
        typeof match.reference === "string" && match.reference.trim() && match.reference.length <= REFERENCE_MAX_LENGTH)) {
      return "A search hit is just one message. If the question is about a reply, the other speaker or surrounding context, " +
        "use read_session with the match reference before answering.";
    }
  },
} as const;
