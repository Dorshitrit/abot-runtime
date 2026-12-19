import { expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { projectRoleSettledCapabilityResults } from "../orchestration/worker-capabilities/settled-results.js";
import { routeFilePayloadAuthor } from "../request/execution-file-payload/author.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { refineExecutionCapabilityInvocations } from "../steps/execution-agent/refinement.js";
import { projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { listRetainedResultRanges } from "../steps/execution-agent/result-range-source.js";
import { activeEvidenceCall, controlsReply, evidenceDescriptor, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { filePayloadFixture, filePayloadInput } from "./support/execution-file-payload-fixture.js";
import { commitToolSearch } from "./support/execution-tool-search.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

const row = "sample | title=red | value=42";
const other = "sample | title=blue | value=12";
const secret = "PRIVATE_UNREQUESTED_TAIL";

async function fixture() {
  const f = await filePayloadFixture();
  const { request, ledger } = f;
  for (const [i, text] of [row, other].entries()) {
    const call = activeEvidenceCall(ledger.current());
    const head = await f.commit({ authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
      intent: "Inspect the data.", controlsJson: JSON.stringify({ path: "data-" + i }) });
    await f.commit({ authority: "runtime", type: "settle_capability_execution", callId: call.callId,
      executionId: head.state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded", observedEffect: "observation",
      summary: "Read data.", references: [{ kind: "tool_target", target: "data-" + i }],
      exactResult: { kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
        result: { tool: "example", ok: true, producedNewInformation: true,
          content: ["header-" + i, text, "next-" + i, secret].join("\n") } } });
  }
  const head = ledger.current(), call = activeEvidenceCall(head);
  const results = projectRoleSettledCapabilityResults({ head, call, ledger });
  const sources = head.state.capabilityExecutions.map(r => buildExecutionCapabilityResultSource(head, r));
  const store = request.contextCompactionStore!;
  store.registerSources(sources);
  store.commit({ kind: "runtime_semantic_compaction_checkpoint_v2", scopeId: "role:supervisor:" + call.callId + ":continuation",
    requestId: request.requestId, roleId: call.roleId, callId: call.callId, sourceRevision: head.revision,
    currentRequestFingerprint: hash(request.prompt), objectiveFingerprint: hash(request.prompt),
    contextLane: "role_continuation", allowedConsumers: ["execution.decision", "execution.response"],
    sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: "Data inspected." })),
    continuation: compactContinuation() });
  const snapshot = captureRequestContextCompaction(store);
  const ref = listRetainedResultRanges(head, call, { tokens: 16000 }, new Set(results.map(r => r.executionId)))[0]!.resultRef;
  const read = (endLine: number) => selectRetainedResultView(request, call, 0, {
    action: "read_result_lines", resultRef: ref, field: "content", startLine: 0, endLine,
  }, head);
  const search = () => selectRetainedResultView(request, call, f.steering.snapshot().version, {
    action: "search_result_text", query: ["sample", "title=red"],
  }, head);
  const controls = (ids: string[]) => refineExecutionCapabilityInvocations(request, {
    head: ledger.current(), call: activeEvidenceCall(ledger.current()),
    capabilities: [evidenceDescriptor], eligibleSessionArtifactPaths: [], steeringSnapshot: f.steering.snapshot(),
    invocations: [{ capabilityId: evidenceDescriptor.capabilityId, operationObjective: "Use the observed format.",
      selectionControls: { path: "out" }, controlsEvidenceExecutionIds: ids }],
  });
  const file = (overrides: Parameters<typeof filePayloadInput>[1] = {}) => routeFilePayloadAuthor(
    deriveTestRequestExecutionScope(request, {}), { author: vi.fn() }, resolveRequestExecutionPolicy("execution-agent-v1").authority,
  ).author(filePayloadInput(results, { call, ...overrides }));
  return { ...f, results, read, search, file, controls, call, snapshot, store };
}

function checkEvidence(messages: unknown) {
  const wire = JSON.stringify(messages);
  expect(wire.split(row)).toHaveLength(2);
  expect(wire).toContain("header-0");
  expect(wire).toContain("next-0");
  expect(wire).not.toContain(secret);
  expect(wire).toContain("Data inspected.");
}

test("file author receives retrieved excerpts once through a separate request view and keeps the exact range last", async () => {
  const f = await fixture();
  f.read(1);
  f.search();
  f.invoke.mockResolvedValueOnce({ text: "Updated.", meta: {} });
  expect(await f.file()).toEqual({ status: "authored", body: "Updated." });
  const [{ modelStep, messages }] = f.invoke.mock.calls[0]!;
  expect(modelStep).toBe("execution.file_payload.raw");
  checkEvidence(messages);
  expect(JSON.stringify(messages)).toContain(other);
  expect((messages as readonly ChatMessage[]).at(-1)?.content).toContain("EXACT_TARGET");
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("controls receive the selected part of a grouped lookup and no evidence for an empty selection", async () => {
  const f = await fixture();
  f.search();
  f.read(1);
  const first = f.results[0]!.executionId;
  f.invoke.mockImplementationOnce(async ({ modelStep, messages }) => {
    expect(modelStep).toBe("capability.controls");
    checkEvidence(messages);
    expect(JSON.stringify(messages)).not.toContain(other);
    expect(JSON.stringify(messages)).not.toContain("header-1");
    return controlsReply();
  });
  await f.controls([first]);
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    expect(JSON.stringify(messages)).not.toContain(row);
    return controlsReply();
  });
  await f.controls([]);
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("a writer drops optional excerpts before compacting or sacrificing its live source", async () => {
  const f = await fixture();
  f.search();
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => ({
    ...((await count(input))!),
    inputTokens: JSON.stringify(input.messages).includes("runtime_retrieved_output_excerpts_v1") ? 32_000 : 1_000,
  }));
  f.invoke.mockResolvedValueOnce({ text: "Updated.", meta: {} });
  expect(await f.file()).toEqual({ status: "authored", body: "Updated." });
  expect(f.countInputTokens.mock.calls.some(([input]) => JSON.stringify(input.messages).includes(row))).toBe(true);
  expect(f.invoke).toHaveBeenCalledOnce();
  const wire = JSON.stringify(f.invoke.mock.calls[0]![0].messages);
  expect(wire).not.toContain(row);
  expect(wire).toContain("EXACT_TARGET");
  expect(wire).toContain("Data inspected.");
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("verified lookups reach both authors after observation and tool discovery", async () => {
  const f = await fixture();
  f.search();
  f.read(1);
  await f.addResult("Another observation.", { target: "additional" });
  const head = await commitToolSearch(f.request, f.ledger, "evidence");
  const call = activeEvidenceCall(head);
  const results = projectRoleSettledCapabilityResults({ head, call, ledger: f.ledger });
  const view = deriveTestRequestExecutionScope(f.request, {});
  expect(projectLookupEvidence(view, head, call, 0, "decision").earlier).toHaveLength(2);
  f.invoke.mockResolvedValueOnce({ text: "Updated.", meta: {} });
  await f.file({ call, settledCapabilityResults: results });
  checkEvidence(f.invoke.mock.calls[0]![0].messages);
  await f.controls([results[0]!.executionId]);
  const controls = f.invoke.mock.calls[1]![0].messages;
  checkEvidence(controls);
  expect(JSON.stringify(controls)).not.toContain(other);
});

test("a fabricated activation without a corresponding ledger transition cannot inherit lookups", async () => {
  const f = await fixture();
  f.search();
  f.invoke.mockResolvedValueOnce({ text: "Updated.", meta: {} });
  await f.file({ call: { ...f.call, activationCount: f.call.activationCount + 1 } });
  const wire = JSON.stringify(f.invoke.mock.calls[0]![0].messages);
  expect(wire).toContain("Data inspected.");
  expect(wire).not.toContain(row);
});

test("steering preserves grouped hits for decisions but controls require a fresh selection", async () => {
  const f = await fixture();
  f.search();
  f.steering.append({ steerId: "update", text: "Change the format." });
  const { earlier } = projectLookupEvidence(f.request, f.ledger.current(), f.call, 1, "decision");
  expect(earlier).toHaveLength(1);
  expect(earlier[0]!.content).toContain(row);
  expect(earlier[0]!.content).not.toContain("outputCoverage");
  await f.controls([f.results[0]!.executionId]);
  const wire = JSON.stringify(f.invoke.mock.calls[0]![0].messages);
  expect(wire).toContain("Change the format.");
  expect(wire).not.toContain("runtime_retrieved_output_excerpts_v1");
  f.search();
  await f.controls([f.results[0]!.executionId]);
  const reselected = JSON.stringify(f.invoke.mock.calls[1]![0].messages);
  expect(reselected.split(row)).toHaveLength(2);
  expect(reselected).not.toContain(other);
});

test("a line already in the selected source appears only in the authoritative range", async () => {
  const f = await fixture();
  f.search();
  f.invoke.mockResolvedValueOnce({ text: "Updated.", meta: {} });
  await f.file({ controls: { path: "data-0" }, preparedPayload: { authoringContract: "execution_file_v1",
    context: { path: "data-0", mode: "range", sourceText: row + "\nnext-00\n" } } });
  const messages = f.invoke.mock.calls[0]![0].messages as readonly ChatMessage[];
  expect(messages.at(-1)?.content).toContain(row);
  expect(JSON.stringify(messages.slice(0, -1))).not.toContain(row);
  expect(runtimeCapsule(messages, "runtime_retrieved_output_excerpts_v1")?.excerpts).toContainEqual(
    expect.objectContaining({ executionId: f.results[0]!.executionId, text: "next-0" }),
  );
  expect(JSON.stringify(messages)).toContain(other);
});
