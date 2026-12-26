import { expect, test } from "vitest";
import { estimateTextTokens } from "../context/token-estimator.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { searchRetainedResultText } from "../steps/execution-agent/result-range-source.js";
import { runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { createRetainedResultFixture, saveDigest } from "./support/retained-result-fixture.js";

const key = '"status"';
type Fragment = { text: string; queryIndexes?: number[] };
const lookup = "runtime_retained_result_lookup_v1";
const reply = (decision: object) => ({ text: JSON.stringify({ decision }), meta: {} });

function records(count: number) {
  return Array.from({ length: count }, (_, i) => ({ padding: "x".repeat(1800), status: "state-" + (51 + i * 17) }));
}

function statuses(text: string) {
  return Array.from(text.matchAll(/"status"\s*:\s*"([^"]+)"/gu), match => match[1]);
}

test.each([0, 2])("the last value can be recovered from the issued catalog alone (JSON indentation %i)", async indent => {
  const rows = records(24);
  const f = await createRetainedResultFixture({ stdout: JSON.stringify(rows, null, indent) });
  saveDigest(f);
  let observed: (string | undefined)[] = [];
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const catalog = runtimeCapsule(messages, "runtime_retained_result_ranges_v1")!;
    const [source] = catalog.sources as { resultRef: string; channels: { field: string; lineCount: number }[] }[];
    const channel = source!.channels[0]!;
    expect(JSON.stringify(messages)).not.toContain("state-");
    if (channel.lineCount === 1) return reply({ action: "search_result_text", query: [key] });
    const endLine = channel.lineCount - 1;
    return reply({ action: "read_result_lines", resultRef: source!.resultRef, field: channel.field,
      startLine: endLine - 3, endLine });
  });
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const view = runtimeCapsule(messages, lookup)!;
    if (view.status === "read") observed = statuses(String(view.text));
    else {
      const matches = view.matches as { lines: { text: string }[] }[];
      observed = matches.flatMap(group => group.lines.flatMap(row => statuses(row.text)));
      expect(view).toMatchObject({ truncated: true, outputCoverage: ["partial"] });
    }
    return reply({ action: "respond" });
  });
  const options = { head: f.head, call: f.call, steeringSnapshot: f.steering.snapshot(),
    allowPlanner: false, allowAuditor: false, includeTitle: false, includeAcknowledgement: false };
  expect((await runExecutionAgentDecision(f.request, options)).decision.action).toBe("respond");
  expect(observed.at(-1)).toBe(rows.at(-1)!.status);
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(f.ledger.current()).toBe(f.head);
});

test.each([3, 24])("repeated matches stay ordered within the search budget (%i occurrences)", async count => {
  const rows = records(count);
  const f = await createRetainedResultFixture({ content: JSON.stringify(rows) });
  const compacted = new Set([f.executionId]);
  for (const query of [key, [key, key]]) {
    const result = searchRetainedResultText(f.head, f.call, { tokens: 16000 }, { query }, compacted);
    if (result.status !== "searched") throw new Error(result.status);
    const hits = result.matches.flatMap<Fragment>(match => "lines" in match ? match.lines : [match]);
    const visible = hits.flatMap(hit => statuses(hit.text));
    expect(visible[0]).toBe(rows[0]!.status);
    expect(visible.at(-1)).toBe(rows.at(-1)!.status);
    expect(visible).toEqual(rows.map(row => row.status).filter(value => visible.includes(value)));
    if (count === 3) expect(visible).toHaveLength(3);
    expect(result.truncated).toBe(count > visible.length);
    if (Array.isArray(query)) {
      expect(result.outputCoverage).toEqual(query.map(() => result.truncated ? "partial" : "complete"));
      for (const hit of hits) expect(hit.queryIndexes).toEqual([0, 1]);
    }
    expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(840);
  }
});

test("dense repeated text keeps both ends without duplicate query indexes or broken characters", async () => {
  const body = "start " + "א🙂".repeat(20_000) + " finish";
  const f = await createRetainedResultFixture({ stdout: body + "\r\nnext" });
  const result = searchRetainedResultText(f.head, f.call, { tokens: 16_000 },
    { query: ["א🙂", "א🙂", "absent"] }, new Set([f.executionId]));
  if (result.status !== "searched") throw new Error(result.status);
  expect(result.outputCoverage).toEqual(["partial", "partial", "none"]);
  expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(840);
  const hits = result.matches.flatMap<Fragment>(match => "lines" in match ? match.lines : [match]);
  expect(hits.at(0)?.text).toMatch(/^start /u);
  expect(hits.at(-1)?.text).toMatch(/ finish$/u);
  for (const hit of hits) {
    expect(hit.queryIndexes).toEqual([0, 1]);
    expect(hit.text).not.toMatch(/[\r\n\p{Surrogate}]/u);
  }
});

test.each([[8, "☁"], [43, "abcabcabcabc"], [14, "🙂".repeat(4)]] as const)(
  "a hit near a fragment boundary keeps its following value (%i rows)", async (length, pad) => {
    const values = Array.from({ length }, (_, i) => ({ status: "s" + i, pad }));
    const f = await createRetainedResultFixture({ content: JSON.stringify(values) });
    const result = searchRetainedResultText(f.head, f.call, { tokens: 16_000 }, { query: [key] }, new Set([f.executionId]));
    if (result.status !== "searched") throw new Error(result.status);
    const visible = result.matches.flatMap(match => "lines" in match ? match.lines.flatMap(row => statuses(row.text)) : []);
    expect(visible[0]).toBe(values[0]!.status);
    expect(visible.at(-1)).toBe(values.at(-1)!.status);
    if (!result.truncated) expect(visible).toEqual(values.map(row => row.status));
  },
);

test("repeats on a long line cannot crowd out the next matching line", async () => {
  const f = await createRetainedResultFixture({ content: "xy ".repeat(2000) + "\nxy LAST" });
  const result = searchRetainedResultText(f.head, f.call, { tokens: 16000 }, { query: ["xy"] }, new Set([f.executionId]));
  expect(result).toMatchObject({ truncated: true, outputCoverage: ["partial"], matches: [{
    lines: expect.arrayContaining([expect.objectContaining({ line: 1, text: "xy LAST" })]),
  }] });
});

test.each([
  { query: ["abab"], content: "ab".repeat(132) },
  { query: [key, '"pad"'], content: JSON.stringify(Array.from({ length: 8 }, (_, i) => ({ status: "s" + i, pad: "" }))) },
])("overlapping snippets that cover the line are presented once ($query)", async ({ query, content }) => {
  const f = await createRetainedResultFixture({ content });
  const result = searchRetainedResultText(f.head, f.call, { tokens: 16000 }, { query }, new Set([f.executionId]));
  expect(result).toMatchObject({ truncated: false, outputCoverage: query.map(() => "complete"),
    matches: [{ lines: [{ text: content, queryIndexes: query.map((_, index) => index) }] }] });
});
