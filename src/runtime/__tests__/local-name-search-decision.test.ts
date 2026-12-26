import { expect, test } from "vitest";
import { localNameSearchResult, LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } from "../../plugin-sdk/index.js";
import { parseExecutionAgentDecisionOutput } from "../steps/execution-agent/decision-parsing.js";
import { createExecutionAgentDecisionFormat } from "../steps/execution-agent/format.js";
import { offerLocalSearch } from "../steps/execution-agent/local-search.js";
import { projectStableExecutionDecisionFormat } from "../steps/execution-agent/stable-decision-format.js";
import { parseStableExecutionAgentDecisionOutput } from "../steps/execution-agent/stable-decision-wire.js";
import { stableDecisionVariants } from "./support/stable-decision-fixture.js";

const readers = ["one", "two", "three"].map(name => ({
  capabilityId: name + "_lookup", localSearchSource: { name, kind: "names" as const }, summary: "Name search",
  controls: { type: "object", additionalProperties: false, required: ["query"],
    properties: { query: { type: "string", minLength: 1, maxLength: LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH } } } as const,
}));

test("the offer requires distinct authorized sources and space for the whole batch", () => {
  expect(offerLocalSearch(readers, [], 2)).toBeUndefined();
  expect(offerLocalSearch(readers, ["one_lookup", "three_lookup"], 3)).toBeUndefined();
  expect(offerLocalSearch(readers, ["one_lookup"], 2)).toEqual(readers.slice(1));
  expect(offerLocalSearch([readers[0]!, readers[0]!], [], 2)).toBeUndefined();
});

test.each([false, true])("a single query binds the exact current offer with stable format %s", stable => {
  const contract = { localSearch: offerLocalSearch(readers, [], 3), maxBatchCapabilityExecutions: 3 };
  const format = stable ? projectStableExecutionDecisionFormat(contract, []) : createExecutionAgentDecisionFormat(contract);
  const action = "search_local_data";
  const variants = stableDecisionVariants(format.schema);
  const joint = variants.filter(entry => entry.properties!.action?.enum?.includes(action));
  expect(joint).toHaveLength(1);
  expect(joint[0]?.properties?.query?.maxLength).toBe(LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH);
  expect(joint[0]?.properties?.query).toMatchObject({
    description: expect.stringContaining("Use one short distinctive keyword in the original language."),
  });
  const parse = (decision: Record<string, unknown>, current = contract) => {
    const wire = JSON.stringify({ decision: { action, query: "camp", ...decision } });
    return stable ? parseStableExecutionAgentDecisionOutput(wire, current, format)
      : parseExecutionAgentDecisionOutput(wire, current);
  };
  expect(parse({})).toMatchObject({ ok: true, decision: {
    action: "invoke_capabilities",
    invocations: readers.map(({ capabilityId }) => ({ capabilityId, selectionControls: { query: "camp" } })),
  } });
  expect(parse({}, { ...contract, localSearch: undefined }).ok).toBe(false);
  expect(parse({}, { ...contract, maxBatchCapabilityExecutions: 2 }).ok).toBe(false);
  expect(parse({ query: " " }).ok).toBe(false);
  expect(parse({ query: "x".repeat(LOCAL_NAME_SEARCH_QUERY_MAX_LENGTH + 1) }).ok).toBe(false);
  expect(parse({ path: "../sibling" }).ok).toBe(false);
  expect(parse({ capabilityId: readers[0]!.capabilityId }).ok).toBe(false);
});

test("only a complete empty page says that names alone were searched", () => {
  const page = (names: string[], truncated: boolean) => JSON.parse(localNameSearchResult(names, truncated).content);
  expect(page([], false)).toEqual({ matches: [], truncated: false, scope: expect.stringMatching(/\S/u) });
  expect(page(["found"], false)).toEqual({ matches: ["found"], truncated: false });
  expect(page([], true)).toEqual({ matches: [], truncated: true });
});

test("never splits a name to fill the last part of the page", () => {
  const output = localNameSearchResult(["valid", "x".repeat(3000)], false);
  expect(JSON.parse(output.content)).toEqual({ matches: ["valid"], truncated: true });
});
