import { expect, test } from "vitest";
import { estimateTextTokens } from "../context/token-estimator.js";
import { createRetainedResultFixture } from "./support/retained-result-fixture.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { listRetainedResultRanges, readRetainedResultLines, searchRetainedResultText } from "../steps/execution-agent/result-range-source.js";
import { activeEvidenceCall } from "./support/execution-controls-evidence-fixture.js";

test("a large raw receipt cannot be listed, read or searched through a stale reference or an unrelated compacted ID", async () => {
  const { head, call, executionId } = await createRetainedResultFixture({ stdout: "x".repeat(16000) + "\nneedle" });
  const [source] = listRetainedResultRanges(head, call, new Set([executionId]));
  const read = { resultRef: source!.resultRef, field: "stdout", startLine: 1, endLine: 1 } as const;
  const budget = { tokens: 1400 };
  for (const ids of [new Set<string>(), new Set(["other-execution"])]) {
    expect(listRetainedResultRanges(head, call, ids)).toEqual([]);
    expect(readRetainedResultLines(head, call, budget, read, ids)).toEqual({ status: "unavailable" });
    expect(searchRetainedResultText(head, call, budget, { query: ["needle", executionId] }, ids))
      .toMatchObject({ matches: [], sources: [] });
  }
});

test("compacting a failed tool exposes every nonempty channel without a verbatim prefix", async () => {
  const { head, call, executionId } = await createRetainedResultFixture({
    ok: false, exitCode: 42, content: "done", stdout: "a".repeat(5000), stderr: "א🙂 diagnostic",
  });
  const budget = { tokens: 1400 };
  const compacted = new Set([executionId]);
  const [source] = listRetainedResultRanges(head, call, compacted);
  expect(source).toMatchObject({ executionId, capabilityId: "evidence.read", channels: [
    { field: "content", shown: 0, total: 4 }, { field: "stdout", shown: 0, total: 5000 }, { field: "stderr", shown: 0, total: 14 },
  ] });
  const selection = { resultRef: source!.resultRef, field: "stderr", startLine: 0, endLine: 120 } as const;
  expect(readRetainedResultLines(head, call, budget, selection, compacted)).toMatchObject({
    status: "read", executionId, capabilityId: "evidence.read", field: "stderr",
    text: "א🙂 diagnostic", startLine: 0, endLine: 0, totalLines: 1, truncated: false,
  });
  expect(readRetainedResultLines(head, call, budget, { ...selection, field: "content" }, compacted)).toMatchObject({
    status: "read", text: "done",
  });
});

test("one receipt exposes its primary content and change as separately searchable and readable channels", async () => {
  const { head, call, executionId } = await createRetainedResultFixture({ content: "seed" });
  const execution = head.state.capabilityExecutions[0]!;
  const exactResult = {
    kind: "registered_tool_execution_result_v1" as const, status: "executed" as const, authority: "registered_plugin" as const,
    result: { tool: "example", ok: true, producedNewInformation: true, content: "shared finding",
      change: { content: "shared finding in change\r\nsecond line", summary: "Description only" } },
  };
  const current = { ...head, state: { ...head.state, capabilityExecutions: [{ ...execution, exactResult }] } };
  const compacted = new Set([executionId]);
  const budget = { tokens: 4096 };
  const [source] = listRetainedResultRanges(current, call, compacted);
  const resultRef = source!.resultRef;
  expect(source!.channels).toMatchObject([{ field: "content", shown: 0, lineCount: 1 }, { field: "change", shown: 0, lineCount: 2 }]);
  expect(searchRetainedResultText(current, call, budget, { query: ["shared finding", "Description only"] }, compacted))
    .toMatchObject({ outputCoverage: ["complete", "none"], matches: [
      { resultRef, field: "content", lines: [{ text: "shared finding" }] },
      { resultRef, field: "change", lines: [{ text: "shared finding in change" }] },
    ] });
  const read = (field: "change" | "content") => readRetainedResultLines(current, call, budget,
    { resultRef, field, startLine: 0, endLine: 0 }, compacted);
  expect(read("content")).toMatchObject({ status: "read", text: "shared finding" });
  expect(read("change")).toMatchObject({ status: "read", text: "shared finding in change\r\n" });
});

test("a zero-based inclusive range preserves CRLF, internal empty lines, Unicode and the final unterminated line", async () => {
  const { head, call, executionId } = await createRetainedResultFixture({ stderr: "alpha\r\n\nא🙂\r\nomega" });
  const compacted = new Set([executionId]);
  const budget = { tokens: 1400 };
  const [source] = listRetainedResultRanges(head, call, compacted);
  const read = (startLine: number, endLine: number) => readRetainedResultLines(head, call, budget, {
    resultRef: source!.resultRef, field: "stderr", startLine, endLine,
  }, compacted);
  expect(source!.channels).toContainEqual(expect.objectContaining({ field: "stderr", lineCount: 4 }));
  expect(read(1, 2)).toMatchObject({ status: "read", text: "\nא🙂\r\n", totalLines: 4, startLine: 1, endLine: 2 });
  expect(read(3, 120)).toMatchObject({ status: "read", text: "omega", endLine: 3, truncated: false });
  for (const [start, end] of [[4, 4], [1, 0], [-1, 0], [0, 1.5]]) {
    expect(read(start!, end!)).toMatchObject({ status: "invalid_range", totalLines: 4 });
  }
});

test("a bounded read declares a partial line; literal search can recover a diagnostic deep inside it", async () => {
  const diagnostic = "[[FATAL.*]]";
  const { head, call, executionId } = await createRetainedResultFixture({ stdout: "noise\n" + "a".repeat(1023) + "🙂" + "b".repeat(20000) + diagnostic + "🙂detail\r\n" });
  const compacted = new Set([executionId]);
  const budget = { tokens: 3800 };
  const [source] = listRetainedResultRanges(head, call, compacted);
  const direct = readRetainedResultLines(head, call, budget,
    { resultRef: source!.resultRef, field: "stdout", startLine: 1, endLine: 1 }, compacted);
  expect(direct).toMatchObject({ status: "read", truncated: true, totalLines: 2 });
  if (direct.status !== "read") throw new Error(direct.status);
  expect(direct.text).toMatch(/^a{1023}🙂b*$/u);
  const find = (query: string) => searchRetainedResultText(head, call, budget, { query }, compacted);
  expect(find(diagnostic)).toMatchObject({ status: "searched", matches: [{
    resultRef: source!.resultRef, field: "stdout", line: 1, text: expect.stringContaining(diagnostic + "🙂detail"), truncated: true,
  }] });
  expect(find("fatal")).toMatchObject({ status: "searched", matches: [], truncated: false });
  expect(find(source!.executionId)).toMatchObject({ status: "searched", matches: [], sources: [
    { resultRef: source!.resultRef, executionId: source!.executionId },
  ] });
  expect(find("a\nb")).toEqual({ status: "unavailable" });
});

test("a bounded lookup can return all 121 requested lines even when they exceed a thousand characters", async () => {
  const lines = Array.from({ length: 121 }, (_, index) => `finding-${index}\n`).join("");
  const { head, call, executionId } = await createRetainedResultFixture({ stderr: lines });
  const compacted = new Set([executionId]);
  const budget = { tokens: 4096 };
  const [source] = listRetainedResultRanges(head, call, compacted);
  expect(lines.length).toBeGreaterThan(1024);
  expect(readRetainedResultLines(head, call, budget, { resultRef: source!.resultRef, field: "stderr", startLine: 0, endLine: 120 }, compacted))
    .toMatchObject({ status: "read", text: lines, truncated: false, endLine: 120 });
});

test("a match that cannot be displayed within the budget is explicitly omitted", async () => {
  const query = "א".repeat(150);
  const { head, call, executionId } = await createRetainedResultFixture({ stderr: "noise".repeat(1000) + query });
  const result = searchRetainedResultText(head, call, { tokens: 60 }, { query }, new Set([executionId]));
  expect(result).toMatchObject({ status: "searched", matches: [], truncated: true });
});

test("one search covers four retained sources and attributes overlapping literals without duplicating evidence", async () => {
  const { head, call } = await createRetainedResultFixture({ content: "seed" });
  const capabilityExecutions = Array.from({ length: 4 }, (_, i) => ({
    ...head.state.capabilityExecutions[0]!, executionId: "obs-" + i,
    references: [{ kind: "tool_target" as const, target: "reports/report-" + i }],
    exactResult: {
      kind: "registered_tool_execution_result_v1" as const, status: "executed" as const, authority: "registered_plugin" as const,
      result: { tool: "example", ok: true, producedNewInformation: true, content: "phase code " + i + "\ncontext\nfinal " + i },
    },
  }));
  const current = { ...head, state: { ...head.state, capabilityExecutions } };
  const compacted = new Set(capabilityExecutions.map(row => row.executionId));
  const subset = new Set(["obs-2"]);
  expect(listRetainedResultRanges(current, call, subset).map(source => source.executionId)).toEqual(["obs-2"]);
  expect(searchRetainedResultText(current, call, { tokens: 16_000 }, { query: "phase" }, subset))
    .toMatchObject({ matches: [{ executionId: "obs-2", text: "phase code 2" }] });
  const result = searchRetainedResultText(current, call, { tokens: 16_000 },
    { query: ["phase", "final", "phase code", "absent"] }, compacted);
  if (result.status !== "searched") throw new Error(result.status);
  expect(result.truncated).toBe(false);
  expect(result.outputCoverage).toEqual(["complete", "complete", "complete", "none"]);
  expect(result.matches).toHaveLength(4);
  for (let i = 0; i < 4; i++) {
    const group = result.matches[i]!;
    expect(group).toMatchObject({ source: "report-" + i, field: "content", lines: [
      { line: 0, text: "phase code " + i, queryIndexes: [0, 2] },
      { line: 2, text: "final " + i, queryIndexes: [1] },
    ] });
    expect(JSON.stringify(group).match(/"context"/g)).toHaveLength(1);
    expect(readRetainedResultLines(current, call, { tokens: 16_000 },
      { resultRef: group.resultRef, field: group.field, startLine: 0, endLine: 0 }, compacted))
      .toMatchObject({ text: "phase code " + i + "\n" });
  }
  expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(840);
});

test("neighbors are optional, distinct from hits, and never attributed as matching text", async () => {
  const { head, call, executionId } = await createRetainedResultFixture({
    content: "before🙂\r\nalpha\r\nbeta\r\nshared\r\nalpha\r\nafter",
    actions: [{ type: "inspect_target", target: "folder/item" }],
  });
  const result = searchRetainedResultText(head, call, { tokens: 2000 },
    { query: ["alpha", "beta", "alpha"] }, new Set([executionId]));
  expect(result).toMatchObject({ matches: [{ source: "item", lines: [
    { line: 1, before: "before🙂", text: "alpha", queryIndexes: [0, 2] },
    { line: 2, text: "beta", queryIndexes: [1] },
    { line: 4, text: "alpha", after: "after", queryIndexes: [0, 2] },
  ] }] });
  expect(JSON.stringify(result).match(/"shared"/g)).toHaveLength(1);
  expect(JSON.stringify(result).match(/"beta"/g)).toHaveLength(1);
});

test("a frequent query cannot crowd out a rare hit or turn an omitted result into a negative", async () => {
  const huge = "\u0000".repeat(256);
  const { head, call, executionId } = await createRetainedResultFixture({ stdout: "common\n".repeat(3000) + "rare\n" + huge });
  const result = searchRetainedResultText(head, call, { tokens: 512 },
    { query: ["common", huge, "rare", "absent"] }, new Set([executionId]));
  if (result.status !== "searched") throw new Error(result.status);
  expect(result.outputCoverage).toEqual(["partial", "partial", "complete", "none"]);
  expect(result.matches).toMatchObject([{ field: "stdout", lines: expect.arrayContaining([
    expect.objectContaining({ line: 3000, text: "rare", queryIndexes: [2] }),
  ]) }]);
  expect(result.truncated).toBe(true);
  expect(estimateTextTokens(JSON.stringify(result))).toBeLessThanOrEqual(512);
});

test("grouped search merges overlapping excerpts but keeps distant literals on the same long line", async () => {
  const output = "🙂".repeat(1000) + "alpha" + ".".repeat(110) + "beta" + ".".repeat(8000) + "gamma";
  const { head, call, executionId } = await createRetainedResultFixture({ content: output });
  const result = searchRetainedResultText(head, call, { tokens: 2000 },
    { query: ["alpha", "gamma", "beta"] }, new Set([executionId]));
  expect(result).toMatchObject({ truncated: false, outputCoverage: ["complete", "complete", "complete"],
    matches: [{ field: "content", lines: [
      { line: 0, queryIndexes: [0, 2], truncated: true, text: expect.stringContaining("alpha" + ".".repeat(110) + "beta") },
      { line: 0, queryIndexes: [1], truncated: true, text: expect.stringContaining("gamma") },
    ] }] });
});

test("a common literal stays bounded across many matching lines and reports omitted matches", async () => {
  const { head, call, executionId } = await createRetainedResultFixture({ content: "note".repeat(6) + "\n", stdout: "note\n".repeat(3000) });
  const budget = { tokens: 512 };
  const result = searchRetainedResultText(head, call, budget, { query: "note" }, new Set([executionId]));
  expect(result).toMatchObject({ status: "searched", truncated: true });
  if (result.status !== "searched") throw new Error(result.status);
  expect(result.matches.length).toBeGreaterThan(1);
  expect(result.matches.length).toBeLessThanOrEqual(8);
  expect(result.matches[0]).toMatchObject({ field: "content", line: 0 });
});

test("approval-ledger restoration resolves the same handle, while missing and foreign sources cannot resolve it", async () => {
  const { ledger, head, call, executionId } = await createRetainedResultFixture({ content: "z".repeat(8000) });
  const compacted = new Set([executionId]);
  const budget = { tokens: 1400 };
  const [source] = listRetainedResultRanges(head, call, compacted);
  const selection = { resultRef: source!.resultRef, field: "content", startLine: 0, endLine: 0 } as const;
  const parked = await ledger.apply({ expectedHead: head, command: { authority: "active_role",
    type: "begin_capability_execution", callId: call.callId, invocationAttempt: call.activationCount,
    capabilityId: "evidence.read", intent: "An independent read.", declaredEffect: "observation", controlsJson: "{}" } });
  if (!parked.ok) throw new Error(parked.code);
  expect(readRetainedResultLines(parked.head, call, budget, selection, compacted)).toEqual({ status: "unavailable" });
  const restored = restoreRoleCallLedgerCheckpoint(JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(ledger))),
    { requestId: head.state.requestId, policy: head.policy });
  const resumed = await restored.apply({ expectedHead: restored.current(), command: { authority: "runtime",
    type: "settle_capability_execution", callId: call.callId, executionId: parked.head.state.capabilityExecutions.at(-1)!.executionId,
    outcome: "succeeded", summary: "Read.", exactResult: {
      kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
      result: { tool: "arbitrary_plugin_tool", ok: true, content: "Read.", producedNewInformation: true },
    } } });
  if (!resumed.ok) throw new Error(resumed.code);
  expect(readRetainedResultLines(resumed.head, call, budget, selection, compacted)).toEqual({ status: "unavailable" });
  expect(readRetainedResultLines(resumed.head, activeEvidenceCall(resumed.head), budget, selection, compacted)).toMatchObject({
    status: "read", text: expect.stringMatching(/^z+$/), truncated: true,
  });
  const foreign = { ...head, state: { ...head.state, requestId: "another-request" } };
  expect(listRetainedResultRanges(foreign, call, compacted)[0]?.resultRef).not.toBe(source!.resultRef);
  const missing = { ...head, state: { ...head.state, capabilityExecutions: [] } };
  for (const unavailable of [foreign, missing]) {
    expect(readRetainedResultLines(unavailable, call, budget, selection, compacted)).toEqual({ status: "unavailable" });
  }
  expect(readRetainedResultLines(head, { ...call, callId: "sibling-call" }, budget, selection, compacted)).toEqual({ status: "unavailable" });
});
