import type { ToolModuleDeclaration } from "../../../../src/plugin-sdk/index.js";

const summaries = new Map([
  [
    "search_one",
    "In Full modes, include a known public HTTPS URL and a topic in the query to find sites via the page's links. Use site:domain for one site. Plain text searches the limited Light catalog.",
  ],
  [
    "search_many",
    "Search multiple topics in Light. In Full modes, give each query a public HTTPS starting URL, or use plain text for all queries to search the limited catalog.",
  ],
  [
    "search_filtered",
    "In Full modes, includeDomains starts a lookup at public sites outside the Light catalog. For local results, put place names in the query. Light has no country index.",
  ],
]);

export function describeLightLookup(
  contract: ToolModuleDeclaration["normalInvocation"],
) {
  return {
    ...contract,
    operations: contract.operations.map((operation) => {
      const summary = summaries.get(operation.operationId);
      if (!summary) return operation;
      const { input } = operation;
      if (
        operation.operationId !== "search_filtered" ||
        !input.properties.country
      )
        return { ...operation, summary };
      // The Light provider accepts ALL or no country. Keep the field optional.
      return {
        ...operation,
        summary,
        input: {
          ...input,
          properties: {
            ...input.properties,
            country: { type: "string" as const, enum: ["ALL"] },
          },
        },
      };
    }),
  };
}
