import { expect, test } from "vitest";
import { createRetainedResultFixture } from "./support/retained-result-fixture.js";
import { captureRoleCallLedgerCheckpoint, restoreRoleCallLedgerCheckpoint } from "../orchestration/role-calls/checkpoint.js";
import { listRetainedResultRanges, readRetainedResultLines, searchRetainedResultText } from "../steps/execution-agent/result-range-source.js";
import { activeEvidenceCall } from "./support/execution-controls-evidence-fixture.js";

test("a failed tool offers only retained channels whose actual text was clipped, including a wholly omitted channel", async () => {
  const { head, call, executionId } = await createRetainedResultFixture({
    ok: false, exitCode: 42, output: "done", stdout: "a".repeat(5000), stderr: "א🙂 diagnostic",
  });
  const budget = { tokens: 1400 };
  const [source] = listRetainedResultRanges(head, call, budget);
  expect(source).toMatchObject({ executionId, capabilityId: "evidence.read", channels: [
    { field: "stdout", shown: 2796, total: 5000 }, { field: "stderr", shown: 0, total: 14 },
  ] });
  const selection = { resultRef: source!.resultRef, field: "stderr", startLine: 0, endLine: 120 } as const;
  expect(readRetainedResultLines(head, call, budget, selection)).toMatchObject({
    status: "read", executionId, capabilityId: "evidence.read", field: "stderr",
    text: "א🙂 diagnostic", startLine: 0, endLine: 0, totalLines: 1, truncated: false,
  });
  expect(readRetainedResultLines(head, call, budget, { ...selection, field: "output" })).toMatchObject({
    status: "read", text: "done",
  });
  expect(listRetainedResultRanges(head, call, { tokens: 5_000 })).toEqual([]);
});

test("a zero-based inclusive range preserves CRLF, internal empty lines, Unicode and the final unterminated line", async () => {
  const { head, call } = await createRetainedResultFixture({ stdout: "x".repeat(5000), stderr: "alpha\r\n\nא🙂\r\nomega" });
  const budget = { tokens: 1400 };
  const [source] = listRetainedResultRanges(head, call, budget);
  const read = (startLine: number, endLine: number) => readRetainedResultLines(head, call, budget, {
    resultRef: source!.resultRef, field: "stderr", startLine, endLine,
  });
  expect(source!.channels).toContainEqual(expect.objectContaining({ field: "stderr", lineCount: 4 }));
  expect(read(1, 2)).toMatchObject({ status: "read", text: "\nא🙂\r\n", totalLines: 4, startLine: 1, endLine: 2 });
  expect(read(3, 120)).toMatchObject({ status: "read", text: "omega", endLine: 3, truncated: false });
  for (const [start, end] of [[4, 4], [1, 0], [-1, 0], [0, 1.5]]) {
    expect(read(start!, end!)).toMatchObject({ status: "invalid_range", totalLines: 4 });
  }
});

test("a bounded read declares a partial line; literal search can recover a diagnostic deep inside it", async () => {
  const diagnostic = "[[FATAL.*]]";
  const { head, call } = await createRetainedResultFixture({ stdout: "noise\n" + "a".repeat(1023) + "🙂" + "b".repeat(20000) + diagnostic + "🙂detail\r\n" });
  const budget = { tokens: 3800 };
  const [source] = listRetainedResultRanges(head, call, budget);
  const direct = readRetainedResultLines(head, call, budget, { resultRef: source!.resultRef, field: "stdout", startLine: 1, endLine: 1 });
  expect(direct).toMatchObject({ status: "read", truncated: true, totalLines: 2 });
  if (direct.status !== "read") throw new Error(direct.status);
  expect(direct.text).toMatch(/^a{1023}🙂b*$/u);
  const find = (query: string) => searchRetainedResultText(head, call, budget, { query });
  expect(find(diagnostic)).toMatchObject({ status: "searched", matches: [{
    resultRef: source!.resultRef, field: "stdout", line: 1, text: expect.stringContaining(diagnostic + "🙂detail"), truncated: true,
  }] });
  expect(find("fatal")).toMatchObject({ status: "searched", matches: [], truncated: false });
  expect(find(source!.executionId)).toMatchObject({ status: "searched", matches: [], sources: [
    { resultRef: source!.resultRef, executionId: source!.executionId },
  ] });
  expect(find("a\nb")).toEqual({ status: "unavailable" });
});

test("all 121 requested lines can exceed a thousand characters and survive an 8K result budget", async () => {
  const lines = Array.from({ length: 121 }, (_, index) => `finding-${index}\n`).join("");
  const { head, call } = await createRetainedResultFixture({ stdout: "x".repeat(16000), stderr: lines });
  const budget = { tokens: 4096 };
  const [source] = listRetainedResultRanges(head, call, budget);
  expect(lines.length).toBeGreaterThan(1024);
  expect(readRetainedResultLines(head, call, budget, { resultRef: source!.resultRef, field: "stderr", startLine: 0, endLine: 120 }))
    .toMatchObject({ status: "read", text: lines, truncated: false, endLine: 120 });
});

test("a match that cannot be displayed within the budget is explicitly omitted", async () => {
  const query = "א".repeat(150);
  const { head, call } = await createRetainedResultFixture({ stderr: "noise".repeat(1000) + query });
  const result = searchRetainedResultText(head, call, { tokens: 60 }, { query });
  expect(result).toMatchObject({ status: "searched", matches: [], truncated: true });
});

test("a common literal stays bounded across many matching lines and reports omitted matches", async () => {
  const { head, call } = await createRetainedResultFixture({ output: "note".repeat(6) + "\n", stdout: "note\n".repeat(3000) });
  const budget = { tokens: 512 };
  const result = searchRetainedResultText(head, call, budget, { query: "note" });
  expect(result).toMatchObject({ status: "searched", truncated: true });
  if (result.status !== "searched") throw new Error(result.status);
  expect(result.matches.length).toBeGreaterThan(1);
  expect(result.matches.length).toBeLessThanOrEqual(8);
  expect(result.matches[0]).toMatchObject({ field: "output", line: 0 });
});

test("approval-ledger restoration resolves the same handle, while missing and foreign sources cannot resolve it", async () => {
  const { ledger, head, call } = await createRetainedResultFixture({ output: "z".repeat(8000) });
  const budget = { tokens: 1400 };
  const [source] = listRetainedResultRanges(head, call, budget);
  const selection = { resultRef: source!.resultRef, field: "output", startLine: 0, endLine: 0 } as const;
  const parked = await ledger.apply({ expectedHead: head, command: { authority: "active_role",
    type: "begin_capability_execution", callId: call.callId, invocationAttempt: call.activationCount,
    capabilityId: "evidence.read", intent: "An independent read.", declaredEffect: "observation", controlsJson: "{}" } });
  if (!parked.ok) throw new Error(parked.code);
  expect(readRetainedResultLines(parked.head, call, budget, selection)).toEqual({ status: "unavailable" });
  const restored = restoreRoleCallLedgerCheckpoint(JSON.parse(JSON.stringify(captureRoleCallLedgerCheckpoint(ledger))),
    { requestId: head.state.requestId, policy: head.policy });
  const resumed = await restored.apply({ expectedHead: restored.current(), command: { authority: "runtime",
    type: "settle_capability_execution", callId: call.callId, executionId: parked.head.state.capabilityExecutions.at(-1)!.executionId,
    outcome: "succeeded", observedEffect: "observation", summary: "Read.", exactResult: {
      kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
      result: { tool: "arbitrary_plugin_tool", ok: true, output: "Read.", producedNewInformation: true },
    } } });
  if (!resumed.ok) throw new Error(resumed.code);
  expect(readRetainedResultLines(resumed.head, call, budget, selection)).toEqual({ status: "unavailable" });
  expect(readRetainedResultLines(resumed.head, activeEvidenceCall(resumed.head), budget, selection)).toMatchObject({
    status: "read", text: expect.stringMatching(/^z+$/), truncated: true,
  });
  const foreign = { ...head, state: { ...head.state, requestId: "another-request" } };
  expect(listRetainedResultRanges(foreign, call, budget)[0]?.resultRef).not.toBe(source!.resultRef);
  const missing = { ...head, state: { ...head.state, capabilityExecutions: [] } };
  for (const unavailable of [foreign, missing]) {
    expect(readRetainedResultLines(unavailable, call, budget, selection)).toEqual({ status: "unavailable" });
  }
  expect(readRetainedResultLines(head, { ...call, callId: "sibling-call" }, budget, selection)).toEqual({ status: "unavailable" });
});
