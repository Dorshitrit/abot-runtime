import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { runExecutionAgentResponse } from "../steps/execution-agent/response-run.js";
import { runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { createRetainedResultFixture, saveDigest } from "./support/retained-result-fixture.js";

const lookupKind = "runtime_retained_result_lookup_v1";

test.each([
  { query: "not in the retained output", truncated: false },
  // A 256-character match made entirely of escaped bytes exceeds the search result's display allowance.
  { query: "\u0000".repeat(256), truncated: true },
])("sends a reference-free search and its coverage to the writer after another lookup ($truncated)", async ({ query, truncated }) => {
  const diagnostic = "observed failure";
  const f = await createRetainedResultFixture({
    content: "Observation.", stdout: "row of saved output\n".repeat(2500),
    stderr: diagnostic + "\n" + "\u0000".repeat(256),
  });
  saveDigest(f);
  const version = f.steering.snapshot().version;
  const select = (query: string) =>
    selectRetainedResultView(f.request, f.call, version, { action: "search_result_text", query }, f.head);
  select(query);
  select(diagnostic);
  const options = { head: f.head, call: f.call, steeringSnapshot: f.steering.snapshot() };
  const expected = truncated ? "Search coverage was partial." : "No matching text was found.";
  f.invoke.mockImplementationOnce(async ({ modelStep, messages }) => {
    expect(modelStep).toBe("execution.response");
    const findings = (messages as ChatMessage[]).flatMap(message => {
      const lookup = message.role === "user" && runtimeCapsule([message], lookupKind);
      return lookup ? [lookup] : [];
    });
    expect(findings).toHaveLength(2);
    const empty = findings.find(row => (row.selection as { query: string }).query === query);
    expect(empty).toMatchObject({ status: "searched", matches: [], sources: [], truncated });
    expect(findings).toContainEqual(expect.objectContaining({
      matches: [expect.objectContaining({ field: "stderr", text: diagnostic })],
    }));
    return { text: empty?.truncated ? "Search coverage was partial." : "No matching text was found.", meta: {} };
  });
  expect(await runExecutionAgentResponse(f.request, options)).toBe(expected);
  expect(f.invoke).toHaveBeenCalledTimes(1);
  expect(f.ledger.current()).toBe(f.head);
  expect(projectLookupEvidence(f.request, f.head, f.call, version + 1, "response")).toEqual({
    latest: undefined, earlier: [], preferredRefs: [],
  });
});

test("an invalid search is feedback to the decision only", async () => {
  const f = await createRetainedResultFixture({ stdout: "raw output\n".repeat(5000) });
  saveDigest(f);
  const version = f.steering.snapshot().version;
  selectRetainedResultView(f.request, f.call, version, { action: "search_result_text", query: "" }, f.head);
  const decision = projectLookupEvidence(f.request, f.head, f.call, version, "decision");
  expect(runtimeCapsule([decision.latest!], lookupKind)).toMatchObject({ status: "unavailable" });
  const writer = projectLookupEvidence(f.request, f.head, f.call, version, "response");
  expect(writer).toEqual({ latest: undefined, earlier: [], preferredRefs: [] });
});
