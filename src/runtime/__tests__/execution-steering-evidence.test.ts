import { expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { resultRefFor } from "../steps/execution-agent/result-range-source.js";
import { runExecutionAgentDecision } from "../steps/execution-agent/run.js";
import { activeEvidenceCall, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { createRetainedResultFixture, saveDigest } from "./support/retained-result-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

const lookupKind = "runtime_retained_result_lookup_v1";
const steerKind = "runtime_active_request_updates_v1";
const diagnostic = "prior output at offset 487";
const change = "Explain the result instead of editing.";

async function fixture(compacted = true) {
  const f = await createRetainedResultFixture({
    stdout: "saved line\n".repeat(5000), stderr: diagnostic + "\nsecond finding",
  });
  if (compacted) saveDigest(f);
  const resultRef = resultRefFor(f.request.requestId, { callId: f.call.callId, executionId: f.executionId });
  const read = (version: number, line: number, head = f.ledger.current()) =>
    selectRetainedResultView(f.request, activeEvidenceCall(head), version, {
      action: "read_result_lines", resultRef, field: "stderr", startLine: line, endLine: line,
    }, head);
  const view = (version: number, consumer: "decision" | "response" = "decision", head = f.ledger.current()) =>
    projectLookupEvidence(f.request, head, activeEvidenceCall(head), version, consumer);
  async function decide() {
    const head = f.ledger.current();
    f.invoke.mockResolvedValueOnce({ text: JSON.stringify({ decision: { action: "respond" } }), meta: {} });
    await runExecutionAgentDecision(f.request, { head, call: activeEvidenceCall(head), steeringSnapshot: f.steering.snapshot(),
      allowPlanner: false, allowAuditor: false, includeTitle: false, includeAcknowledgement: false });
    return f.invoke.mock.calls.at(-1)![0].messages as ChatMessage[];
  }
  return { ...f, read, view, decide };
}

test("successive directions retain verified hits before the new user instructions, without misses or replay", async () => {
  const f = await fixture();
  f.read(0, 0);
  const miss = { action: "search_result_text" as const, query: "missing phrase" };
  for (let i = 0; i < 2; ++i) selectRetainedResultView(f.request, f.call, 0, miss, f.head);
  expect(f.view(0).replay).toBeDefined();
  f.steering.append({ steerId: "a", text: "Answer in Hebrew." });
  f.steering.append({ steerId: "b", text: change });
  const messages = await f.decide();
  expect(runtimeCapsule(messages, steerKind)).toMatchObject({ version: 2, updates: [
    { text: "Answer in Hebrew." }, { text: change },
  ] });
  expect(runtimeCapsule(messages, lookupKind)).toMatchObject({ status: "read", text: diagnostic + "\n" });
  expect(messages.findIndex(row => row.content.includes(diagnostic)))
    .toBeLessThan(messages.findIndex(row => row.content.includes(change)));
  expect(JSON.stringify(messages).split(diagnostic)).toHaveLength(2);
  expect(JSON.stringify(messages)).not.toContain(miss.query);
  expect(f.view(2)).toMatchObject({ latest: undefined, earlier: [expect.anything()] });
  expect(f.view(2).replay).toBeUndefined();
  expect(f.view(0).earlier).toEqual([]);
  // A new decision can select the same source explicitly for a new author.
  expect(f.view(2, "response").latest).toBeUndefined();
  f.read(2, 1);
  expect(f.view(2).earlier).toHaveLength(1);
  expect(f.view(2, "response").earlier).toEqual([]);
  f.read(2, 0);
  expect(f.view(2, "response").latest?.content).toContain(diagnostic);
  expect(JSON.stringify(await f.decide()).split(diagnostic)).toHaveLength(2);
  expect(f.ledger.current()).toBe(f.head);
});

test("a large result outside the checkpoint stays whole across successive steering decisions", async () => {
  const f = await fixture(false);
  const store = f.request.contextCompactionStore!;
  const source = { sourceRef: "recall:prior", content: "Earlier observation." };
  const binding = { sourceRef: source.sourceRef, sourceFingerprint: hash(source.content) };
  store.registerSources([{ ...source, ...binding }]);
  store.commit({
    kind: "runtime_semantic_compaction_checkpoint_v2", scopeId: "role:supervisor:" + f.call.callId + ":continuation",
    requestId: f.request.requestId, roleId: f.call.roleId, callId: f.call.callId, sourceRevision: f.head.revision,
    currentRequestFingerprint: hash(f.request.prompt), objectiveFingerprint: hash(f.request.prompt),
    contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
    sourceDigests: [{ ...binding, digest: source.content }], continuation: compactContinuation(),
  });
  for (const [index, text] of [change, "Answer in Hebrew."].entries()) {
    f.steering.append({ steerId: String(index), text });
    const messages = await f.decide();
    const raw = messages.find(row => row.role === "tool" && row.toolCallId === f.executionId);
    expect(JSON.parse(raw!.content).result.adapterResult.result).toMatchObject({
      stdout: "saved line\n".repeat(5000), stderr: diagnostic + "\nsecond finding",
    });
    expect(runtimeCapsule(messages, "runtime_retained_result_ranges_v1")).toBeUndefined();
    expect(runtimeCapsule(messages, steerKind)).toMatchObject({ version: index + 1 });
    expect(f.view(index + 1).earlier).toEqual([]);
  }
});

test("a receipt settled across steering is visible beside prior evidence, stale selections cannot replace it", async () => {
  const f = await fixture();
  f.read(0, 0);
  f.steering.append({ steerId: "a", text: change });
  await f.addResult("handle=opaque-77 next=3");
  const messages = await f.decide();
  expect(JSON.stringify(messages).split(diagnostic)).toHaveLength(2);
  expect(messages.some(row => row.role === "tool" && row.content.includes("handle=opaque-77 next=3"))).toBe(true);
  expect(runtimeCapsule(messages, steerKind)).toMatchObject({ version: 1 });
  f.read(0, 1);
  f.read(1, 1, f.head);
  expect(f.view(1).latest).toBeUndefined();
  expect(f.view(1).earlier).toHaveLength(1);
  const current = f.ledger.current();
  const changed = { ...current, state: { ...current.state, capabilityExecutions: current.state.capabilityExecutions.slice(1) } };
  f.steering.append({ steerId: "b", text: "Keep going." });
  expect(f.view(2, "decision", changed).earlier).toEqual([]);
  expect(f.view(2).earlier).toHaveLength(1);
});

test("a tight provider budget omits earlier text without losing its lookup or the accepted steer", async () => {
  const f = await fixture();
  f.read(0, 0);
  f.steering.append({ steerId: "a", text: change });
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => ({
    ...((await count(input))!), inputTokens: JSON.stringify(input.messages).includes(diagnostic) ? 32_000 : 1_000,
  }));
  const tight = await f.decide();
  expect(runtimeCapsule(tight, lookupKind)).toBeUndefined();
  expect(runtimeCapsule(tight, "runtime_retained_result_coverage_v1")).toMatchObject({ omittedLookupCount: 1 });
  expect(runtimeCapsule(tight, "runtime_retained_result_ranges_v1")).toBeDefined();
  expect(runtimeCapsule(tight, steerKind)).toMatchObject({ version: 1 });
  f.countInputTokens.mockImplementation(count);
  expect(runtimeCapsule(await f.decide(), lookupKind)).toMatchObject({ text: diagnostic + "\n" });
});
