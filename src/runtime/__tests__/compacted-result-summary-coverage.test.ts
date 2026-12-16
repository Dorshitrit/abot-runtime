import { expect, test } from "vitest";
import { projectExecutionPayloadCompactedEvidence } from "../request/execution-payload-compacted-evidence.js";
import {
  compactedSourceFixture,
  payloadSourceContext,
  settledSource,
} from "./support/compacted-execution-source-fixture.js";

const cases = [
  { content: "Done" },
  { content: "\nDone\n" },
  { content: "\nDone\n", summary: "Done" },
  { content: "Done", summary: "\nDone\n" },
  { content: " Done", summary: "Done" },
  { content: "Done\t", summary: "Done" },
  { content: "Done", summary: "done" },
  { content: "Done", summary: "Independent finding" },
];

test.each(cases)(
  "only explicit producer summaries survive compaction of $content / $summary",
  ({ content, summary }) => {
    const result = settledSource("execution-1", "INDEPENDENT_REFERENCE");
    if (result.adapterResult?.kind !== "registered_tool_execution_result_v1")
      throw new Error("fixture must provide registered content");
    const source = {
      ...result,
      adapterResult: {
        ...result.adapterResult,
        result: { ...result.adapterResult.result, content, ...(summary ? { summary } : {}) },
      },
    };
    const before = JSON.stringify(source);
    const f = compactedSourceFixture([source]);
    const projection = projectExecutionPayloadCompactedEvidence(
      f.request,
      payloadSourceContext(f.results),
      f.results,
    );
    const receipt = projection.results[0]!;
    expect(receipt).not.toHaveProperty("adapterResult");
    expect(receipt).toMatchObject({
      compactedSourceRef: "tool-result:execution-1",
      assessment: { content: "INDEPENDENT_REFERENCE" },
    });
    if (summary) expect(receipt).toMatchObject({ summary });
    else expect(receipt).not.toHaveProperty("summary");
    expect(projection.evidence?.sources[0]?.digest).toBe("DIGEST_execution-1");
    expect(JSON.stringify(source)).toBe(before);
  },
);

test("a compacted summary covers only the original content", () => {
  const f = compactedSourceFixture();
  const result = f.results[0]!;
  if (result.adapterResult?.kind !== "registered_tool_execution_result_v1")
    throw new Error("fixture must provide registered content");
  const fresh = {
    ...result,
    adapterResult: {
      ...result.adapterResult,
      result: { ...result.adapterResult.result, content: "New result" },
    },
  };
  const projection = projectExecutionPayloadCompactedEvidence(
    f.request,
    payloadSourceContext([fresh]),
    [fresh],
  );
  expect(projection.results[0]).toBe(fresh);
  expect(projection.evidence).toBeUndefined();
});
