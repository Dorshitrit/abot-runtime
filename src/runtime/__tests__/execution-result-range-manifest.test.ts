import { expect, test } from "vitest";
import { estimateMessageTokens } from "../context/token-estimator.js";
import {
  buildRetainedRangeManifest, planRetainedIndexRows, planRetainedResponseSummaries, projectRetainedRangeDigests,
  retainedRangeManifestExecutionIds,
} from "../steps/execution-agent/result-range-manifest.js";
import type { RetainedResultRange } from "../steps/execution-agent/result-range-source.js";

const receipts: RetainedResultRange[] = Array.from({ length: 96 }, (_, index) => ({
  resultRef: "result-" + String(index).padStart(16, "0"),
  executionId: "execution-" + index,
  capabilityId: "plugin.קריאה",
  channels: [{ field: "stdout", shown: 815, total: 950, lineCount: 10 }, { field: "stderr", shown: 0, total: 17, lineCount: 1 }],
}));

test.each([4_096, 8_192, 32_000])("the %i-token catalog is bounded and names global search for omitted sources", available => {
  const estimation = { messageOverheadTokens: 27, nonAsciiBytesPerToken: 1, asciiCharactersPerToken: 2 };
  const offer = buildRetainedRangeManifest(receipts, available, estimation)!;
  const view = JSON.parse(offer.message.content);
  expect(estimateMessageTokens(offer.message, estimation)).toBeLessThanOrEqual(Math.min(1_024, Math.floor(available / 8)));
  expect(offer.hidesSources).toBe(true);
  expect(view.omittedSourceCount).toBe(96 - view.sources.length);
  expect(view.searchAction).toBe("search_result_text");
  expect(view.action).toBe("read_result_lines");
  expect(view.use).toContain("including omitted sources");
  expect(view.sources.map((row: RetainedResultRange) => row.resultRef))
    .toEqual(receipts.slice(-view.sources.length).reverse().map(source => source.resultRef));
  expect(retainedRangeManifestExecutionIds(offer.message)).toEqual(new Set(receipts.map(source => source.executionId)));
  for (const key of ["olderCursor", "newestCursor", "listAction"]) expect(view).not.toHaveProperty(key);
});

test("a result discovered by searching old evidence has priority, stale and duplicate references do not add rows", () => {
  const references = [receipts[0]!.resultRef, "foreign", receipts[0]!.resultRef];
  const offer = buildRetainedRangeManifest(receipts, 8_000, undefined, references)!;
  const shown: RetainedResultRange[] = JSON.parse(offer.message.content).sources;
  expect(shown[0]).toEqual(receipts[0]);
  expect(shown[1]).toEqual(receipts.at(-1));
  expect(new Set(shown.map(row => row.resultRef)).size).toBe(shown.length);
});

test("eleven single-channel results fit in the same catalog using their checkpoint IDs even after promotion", () => {
  const sources = receipts.slice(0, 11).map(({ resultRef }, index) => ({
    resultRef, executionId: "capability-execution-" + (index + 1), capabilityId: "arbitrary.read",
    channels: [{ field: "content" as const, shown: 0, total: 20_000 + index, lineCount: 140 }],
  }));
  const sourceIds = new Map(sources.map((source, index) => [source.executionId, "#" + (index + 1)]));
  const preferred = [sources[1]!.resultRef, sources[5]!.resultRef];
  const original = buildRetainedRangeManifest(sources, 32_000, undefined, preferred)!;
  const offer = buildRetainedRangeManifest(sources, 32_000, undefined, preferred, { sourceIds })!;
  expect(original.hidesSources).toBe(true);
  expect(offer.hidesSources).toBe(false);
  expect(estimateMessageTokens(offer.message)).toBeLessThanOrEqual(1_024);
  const rows = JSON.parse(offer.message.content).sources;
  expect(rows).toHaveLength(sources.length);
  expect(rows[0].sourceId).toBe("#2");
  for (const { executionId, resultRef, channels } of sources) {
    expect(rows).toContainEqual({ sourceId: sourceIds.get(executionId), resultRef, channels });
  }
});

test("a mixed catalog only shortens bound sources and preserves raw result identities", () => {
  const [raw, bound] = receipts;
  const sourceIds = new Map([[bound!.executionId, "#7"]]);
  const catalog = buildRetainedRangeManifest([raw!, bound!], 32_000, undefined, [], { sourceIds })!;
  expect(JSON.parse(catalog.message.content).sources).toEqual([
    { sourceId: "#7", resultRef: bound!.resultRef, channels: bound!.channels }, raw,
  ]);
});

test("a long label does not hide the source identity, line counts, or the search action", () => {
  const source = { ...receipts[1]!, capabilityId: "א🙂".repeat(8_000) };
  const sources = [receipts[0]!, source, receipts[2]!];
  const offer = buildRetainedRangeManifest(sources, 6_000, undefined, [source.resultRef])!;
  const view = JSON.parse(offer.message.content);
  expect(estimateMessageTokens(offer.message)).toBeLessThanOrEqual(750);
  expect(view.sources[0]).toEqual({ resultRef: source.resultRef, executionId: source.executionId, channels: source.channels });
  expect(view.sources[1]).toEqual(sources[2]);
  expect(view.searchAction).toBe("search_result_text");
});

test("a window too small for even one full receipt can still expose global search", () => {
  const offer = buildRetainedRangeManifest(receipts, 1_000)!;
  const view = JSON.parse(offer.message.content);
  expect(view.sources).toEqual([]);
  expect(view.omittedSourceCount).toBe(96);
  expect(view.searchAction).toBe("search_result_text");
  expect(estimateMessageTokens(offer.message)).toBeLessThanOrEqual(125);
});

test("actual envelope admission can shrink the index to global search even before a checkpoint exists", () => {
  const index = buildRetainedRangeManifest(receipts, 8_192)!;
  const rows = planRetainedIndexRows(index.message)!;
  expect(rows.rowCount).toBeGreaterThan(1);
  expect(rows.render(rows.rowCount)).toBe(index.message);
  const floor = JSON.parse(rows.render(0).content);
  expect(floor).toMatchObject({ sources: [], omittedSourceCount: 96, searchAction: "search_result_text" });
  expect(floor).not.toHaveProperty("use");
  const partial = JSON.parse(rows.render(1).content);
  expect(partial.sources).toEqual(JSON.parse(index.message.content).sources.slice(0, 1));
  expect(partial.omittedSourceCount).toBe(95);
  expect(planRetainedIndexRows({ ...index.message })).toBeUndefined();
});

test("one retained source offers zero-based inclusive line reading", () => {
  const catalog = buildRetainedRangeManifest([receipts[0]!], 8_000)!;
  const view = JSON.parse(catalog.message.content);
  expect(view.sources).toEqual([receipts[0]]);
  expect(view.use).toContain("zero-based and inclusive");
  expect(catalog.hidesSources).toBe(false);
  expect(view.omittedSourceCount).toBeUndefined();
  expect(buildRetainedRangeManifest([], 8_000)).toBeUndefined();
  expect(buildRetainedRangeManifest(receipts, 32)).toBeUndefined();
});

test("verified digests stay on their advertised rows, including budgeted excerpts", () => {
  const usable = 4_096;
  const selected = buildRetainedRangeManifest(receipts, usable, undefined, [receipts[0]!.resultRef])!;
  const original = JSON.parse(selected.message.content);
  const digests = new Map(receipts.map(row => [row.executionId, ("Receipt " + row.executionId + " observed partial evidence. ").repeat(500)]));
  const projection = projectRetainedRangeDigests(selected.message, digests)!;
  const enriched = JSON.parse(projection.content);
  expect(enriched.omittedSourceCount).toBe(original.omittedSourceCount);
  expect(enriched.sources).toHaveLength(original.sources.length);
  for (const [index, source] of enriched.sources.entries()) {
    const { digestExcerpt, ...identity } = source;
    expect(identity).toEqual(original.sources[index]);
    expect(digestExcerpt).toContain("Receipt " + source.executionId + " ");
    expect(digestExcerpt).toMatch(/ \[…\]$/u);
  }
  expect(estimateMessageTokens(projection)).toBeLessThanOrEqual(2 * Math.floor(usable / 8));
  expect(retainedRangeManifestExecutionIds(selected.message)).toEqual(new Set(receipts.map(row => row.executionId)));
  expect(retainedRangeManifestExecutionIds({ ...selected.message })).toBeUndefined();
  expect(projectRetainedRangeDigests({ ...selected.message }, digests)).toBeUndefined();
});

test("passive summary projection includes only known visible digests and reports omitted coverage", () => {
  const first = buildRetainedRangeManifest(receipts, 8_192)!;
  const newest = receipts.at(-1)!;
  const digests = new Map([[newest.executionId, "Short partial summary."], [receipts[0]!.executionId, "An older receipt."]]);
  const passive = projectRetainedRangeDigests(first.message, digests, true)!;
  const view = JSON.parse(passive.content);
  expect(view.kind).toBe("runtime_retained_result_summaries_v1");
  expect(view.sources).toEqual([{ ...newest, digest: "Short partial summary." }]);
  for (const field of ["action", "searchAction", "use", "olderCursor", "newestCursor"]) expect(view).not.toHaveProperty(field);
  const noVisibleDigests = new Map([[receipts[0]!.executionId, "An older receipt."]]);
  expect(projectRetainedRangeDigests(first.message, noVisibleDigests)).toBe(first.message);
  const emptyProjection = projectRetainedRangeDigests(first.message, noVisibleDigests, true)!;
  expect(JSON.parse(emptyProjection.content)).toEqual({
    kind: "runtime_retained_result_summaries_v1", authority: "canonical_role_call_ledger",
    presenceEffect: "passive_evidence_only", omittedSummaries: true, sources: [],
  });
  expect(estimateMessageTokens(emptyProjection)).toBeLessThanOrEqual(2_048);
  expect(projectRetainedRangeDigests(first.message, new Map([["foreign-execution", "Unrelated."]]), true)).toBeUndefined();
  expect(projectRetainedRangeDigests(first.message, new Map(), true)).toBeUndefined();
});

test("an oversized indivisible ID in a summary keeps the marked receipt and its actual read binding", () => {
  const newest = { ...receipts.at(-1)!, executionId: "id".repeat(8_192), capabilityId: "cap".repeat(8_192) };
  const page = buildRetainedRangeManifest([...receipts, newest], 2_704)!;
  const digests = new Map([[newest.executionId, "unsplittable_token".repeat(8_192)]]);
  const projection = projectRetainedRangeDigests(page.message, digests)!;
  const [row] = JSON.parse(projection.content).sources;
  expect(row).toEqual({ resultRef: newest.resultRef, channels: newest.channels, digestOmitted: true });
  expect(estimateMessageTokens(projection)).toBeLessThanOrEqual(676);
});

test("a response can receive all 96 summaries once, prioritizing selected and discovered evidence", () => {
  const current = buildRetainedRangeManifest(receipts, 4_096)!;
  const currentRefs = JSON.parse(current.message.content).sources.map((row: RetainedResultRange) => row.resultRef);
  const preferredRefs = [receipts[5]!.resultRef, receipts[0]!.resultRef, receipts[5]!.resultRef,
    receipts[1]!.resultRef, receipts[2]!.resultRef, "foreign"];
  const digests = new Map(receipts.map(source => [source.executionId, "Verified summary of " + source.executionId]));
  digests.set("foreign", "Not on this ledger.");
  const plan = planRetainedResponseSummaries(current.message, digests, preferredRefs,
    { availableInputTokens: 32_000 })!;
  const empty = JSON.parse(plan.render(0).content);
  expect(empty.sources).toEqual([]);
  expect(empty.omittedSummaryCount).toBe(96);
  expect(plan.rowCount).toBe(96);
  const full = JSON.parse(plan.render(plan.rowCount).content);
  const refs = full.sources.map((source: RetainedResultRange) => source.resultRef);
  const prioritized = [receipts[5]!.resultRef, receipts[0]!.resultRef, receipts[1]!.resultRef, receipts[2]!.resultRef, ...currentRefs];
  expect(refs.slice(0, prioritized.length)).toEqual(prioritized);
  expect(new Set(refs)).toEqual(new Set(receipts.map(row => row.resultRef)));
  expect(full).not.toHaveProperty("omittedSummaryCount");
  expect(plan.render(plan.rowCount).content).not.toContain("Not on this ledger.");
  expect(full.sources.every((row: { executionId: string; digest: string }) => row.digest === digests.get(row.executionId))).toBe(true);
  for (const field of ["action", "searchAction", "use", "olderCursor", "newestCursor", "channels"]) {
    expect(plan.render(plan.rowCount).content).not.toContain('"' + field + '"');
  }
  expect(planRetainedResponseSummaries({ ...current.message }, digests, preferredRefs,
    { availableInputTokens: 32_000 })).toBeUndefined();
});

test("a response with different token costs fits a prefix of complete receipts including an excerpt from an older receipt", () => {
  const first = buildRetainedRangeManifest(receipts, 8_192, { asciiCharactersPerToken: 4 })!;
  const response = { availableInputTokens: 1_200, tokenEstimation: {
    asciiCharactersPerToken: 1.2, nonAsciiBytesPerToken: 1, messageOverheadTokens: 80,
  } };
  const digests = new Map(receipts.map(row => [row.executionId, ("תוצאה ארוכה עם מילות בדיקה " + row.executionId + " ").repeat(2_000)]));
  const priority = [receipts[0]!.resultRef];
  const plan = planRetainedResponseSummaries(first.message, digests, priority, response)!;
  expect(plan.rowCount).toBeGreaterThan(0);
  expect(plan.rowCount).toBeLessThan(96);
  for (let count = 0; count <= plan.rowCount; count++) {
    const page = plan.render(count);
    expect(estimateMessageTokens(page, response.tokenEstimation)).toBeLessThanOrEqual(response.availableInputTokens);
    const view = JSON.parse(page.content);
    expect(view.sources).toHaveLength(count);
    expect(view.omittedSummaryCount).toBe(96 - count);
    if (count) expect(view.sources[0]).toMatchObject({ resultRef: receipts[0]!.resultRef, digestExcerpt: expect.stringContaining(" […]") });
  }
  expect(planRetainedResponseSummaries(first.message, digests, priority, { ...response, availableInputTokens: 8 })).toBeUndefined();
});
