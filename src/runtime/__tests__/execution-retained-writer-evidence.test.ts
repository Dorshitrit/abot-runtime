import { expect, test, vi } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderStreamDisconnectionError } from "../../model-gateway/protocol/provider-stream-disconnection.js";
import { filePayloadOutput } from "./support/execution-file-output-fixture.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import type { RequestToolResultsView } from "../context/request-tool-results.js";
import { createSemanticCompactionSha256Fingerprint as hash } from "../context/semantic-compaction/contracts.js";
import { captureRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { projectRoleSettledCapabilityResults } from "../orchestration/worker-capabilities/settled-results.js";
import { routeFilePayloadAuthor } from "../request/execution-file-payload/author.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { refineExecutionCapabilityInvocations } from "../steps/execution-agent/refinement.js";
import { projectLookupEvidence, selectRetainedResultView } from "../steps/execution-agent/result-range-context.js";
import { createSelectedResultLookup, resultRefFor } from "../steps/execution-agent/result-range-source.js";
import { activeEvidenceCall, controlsReply, evidenceDescriptor, runtimeCapsule } from "./support/execution-controls-evidence-fixture.js";
import { filePayloadFixture, filePayloadInput } from "./support/execution-file-payload-fixture.js";
import { commitToolSearch } from "./support/execution-tool-search.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

const row = "sample | title=red | value=42";
const other = "sample | title=blue | value=12";
const secret = "PRIVATE_UNREQUESTED_TAIL";

async function fixture(content?: string) {
  const f = await filePayloadFixture();
  const { request, ledger } = f;
  for (const [i, text] of [row, other].entries()) {
    const call = activeEvidenceCall(ledger.current());
    const head = await f.commit({ authority: "active_role", type: "begin_capability_execution", callId: call.callId,
      invocationAttempt: call.activationCount, capabilityId: "evidence.read", declaredEffect: "observation",
      intent: "Inspect the data.", controlsJson: JSON.stringify({ path: "data-" + i }) });
    await f.commit({ authority: "runtime", type: "settle_capability_execution", callId: call.callId,
      executionId: head.state.capabilityExecutions.at(-1)!.executionId, outcome: "succeeded",
      summary: "Read data.", references: [{ kind: "tool_target", target: "data-" + i }],
      exactResult: { kind: "registered_tool_execution_result_v1", status: "executed", authority: "registered_plugin",
        result: { tool: "example", ok: true, producedNewInformation: true,
          content: content ?? ["header-" + i, text, "next-" + i, secret].join("\n") } } });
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
  const ref = resultRefFor(request.requestId, results[0]!);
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

test("a writer can search exact request results but never a summary-only row", async () => {
  const f = await fixture();
  const { invocationAttempt, callId, executionId, capabilityId, outcome } = f.results[1]!;
  const summary = { invocationAttempt, callId, executionId, capabilityId, outcome, summary: other };
  const view: RequestToolResultsView = {
    sourceRevision: f.ledger.current().revision, results: [f.results[0]!, summary],
  };
  const budget = { tokens: 16_000 };
  const lookup = createSelectedResultLookup(f.request.requestId, view.results, budget);
  expect(lookup?.search({ query: "title=red" })).toMatchObject({ status: "searched", matches: [{ text: row }] });
  expect(lookup?.search({ query: "title=blue" })).toMatchObject({ status: "searched", matches: [] });
  expect(createSelectedResultLookup(f.request.requestId, [summary], budget)).toBeUndefined();
});

function writerFrame(messages: unknown, selection: object | string) {
  const text = typeof selection === "string"
    ? filePayloadOutput(messages, selection, "evidence")
    : filePayloadOutput(messages, JSON.stringify(selection), "lookup");
  return { text, meta: {} };
}

test("a file author can search and read verified originals without sharing selections with EA or the next author", async () => {
  const f = await fixture();
  const search = { action: "search_result_text", query: "title=red" };
  const body = "Updated using 42.\r\n";
  f.invoke.mockImplementationOnce(async ({ messages }) => writerFrame(messages, search));
  f.invoke.mockImplementationOnce(async ({ messages }) => {
    const reply = runtimeCapsule(messages, "runtime_writer_lookup_v1");
    expect(reply).toMatchObject({
      authority: "passive_reference_only",
      result: { status: "searched", matches: [{ field: "content", line: 1, text: row }] },
    });
    const { matches } = reply!.result as { matches: { resultRef: string }[] };
    return writerFrame(messages, {
      action: "read_result_lines", resultRef: matches[0]!.resultRef, field: "content", startLine: 0, endLine: 1,
    });
  });
  f.invoke.mockResolvedValueOnce({ text: body, meta: {} });
  await expect(f.file()).resolves.toEqual({ status: "authored", body });
  expect(f.invoke).toHaveBeenCalledTimes(3);
  for (const [{ modelStep, messages }] of f.invoke.mock.calls) {
    expect(modelStep).toBe("execution.file_payload.raw");
    expect((messages as readonly ChatMessage[]).at(-1)?.content).toContain("EXACT_TARGET");
    expect(JSON.stringify(messages)).not.toContain(secret);
    expect(JSON.stringify(messages)).not.toContain(other);
  }
  expect(JSON.stringify(f.invoke.mock.calls[0]![0].messages)).not.toContain(row);
  const final = f.invoke.mock.calls[2]![0].messages as readonly ChatMessage[];
  const replies = final.filter(message => message.role === "user" && message.content.startsWith('{"kind":"runtime_writer_lookup_v1"'));
  expect(replies.map(message => JSON.parse(message.content))).toContainEqual(expect.objectContaining({
    authority: "passive_reference_only",
    result: expect.objectContaining({ status: "read", startLine: 0, endLine: 1, text: "header-0\n" + row + "\n" }),
  }));
  expect(projectLookupEvidence(f.request, f.ledger.current(), f.call, 0, "decision")).toMatchObject({
    latest: undefined, earlier: [], preferredRefs: [],
  });
  f.invoke.mockResolvedValueOnce({ text: "Unrelated.", meta: {} });
  await expect(f.file({ executionId: "sibling-write" })).resolves.toMatchObject({ status: "authored" });
  const sibling = f.invoke.mock.calls[3]![0].messages;
  expect(runtimeCapsule(sibling, "runtime_writer_lookup_v1")).toBeUndefined();
  expect(JSON.stringify(sibling)).not.toContain(row);
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test.each([
  { selection: { action: "search_result_text", query: "title=missing" }, expected: { status: "searched", matches: [] } },
  { selection: { action: "read_result_lines", resultRef: "result-0000000000000000", field: "content", startLine: 0, endLine: 3 },
    expected: { status: "unavailable" } },
])("a writer can still request evidence after $selection.action returns no usable text", async ({ selection, expected }) => {
  const f = await fixture();
  const reason = "The requested product details are missing.";
  f.invoke.mockImplementationOnce(async ({ messages }) => writerFrame(messages, selection));
  f.invoke.mockImplementationOnce(async ({ messages }) => writerFrame(messages, reason));
  await expect(f.file()).rejects.toMatchObject({ code: "payload_author_evidence_required", message: reason });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  const next = f.invoke.mock.calls[1]![0].messages;
  expect(runtimeCapsule(next, "runtime_writer_lookup_v1")).toMatchObject({ result: expected });
  expect(JSON.stringify(next)).not.toContain(row);
  expect(JSON.stringify(next)).not.toContain(other);
  expect(JSON.stringify(next)).not.toContain(secret);
});

test("an identical writer lookup stops at the evidence handoff without preparing file bytes", async () => {
  const f = await fixture();
  f.invoke.mockImplementation(async ({ messages }) => writerFrame(messages, { action: "search_result_text", query: "title=red" }));
  await expect(f.file()).rejects.toMatchObject({ code: "payload_author_evidence_required" });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("a stale receipt and a different call cannot grant a file author access to compacted sources", async () => {
  const f = await fixture();
  const [first, second] = f.results;
  f.invoke.mockResolvedValueOnce({ text: "Updated.", meta: {} });
  await expect(f.file({ settledCapabilityResults: [
    { ...first!, invocationAttempt: first!.invocationAttempt + 1 },
    { ...second!, callId: "foreign-call" },
  ] })).resolves.toMatchObject({ status: "authored" });
  const messages = f.invoke.mock.calls[0]![0].messages;
  const assignment = runtimeCapsule(messages, "execution_file_assignment_v1");
  expect(assignment!.outputProtocol).not.toHaveProperty("lookupPrefix");
  expect(JSON.stringify(messages)).not.toContain(other);
});

test("empty compacted text does not advertise lookup", async () => {
  const f = await fixture("");
  f.invoke.mockResolvedValueOnce({ text: "Unrelated.", meta: {} });
  await expect(f.file()).resolves.toMatchObject({ status: "authored" });
  expect(JSON.stringify(f.invoke.mock.calls[0]![0].messages)).not.toContain("lookupPrefix");
});

test("a change in direction during lookup cannot commit the old body", async () => {
  const f = await fixture();
  f.invoke.mockImplementationOnce(async ({ messages }) => writerFrame(messages, { action: "search_result_text", query: "title=red" }));
  f.invoke.mockImplementationOnce(async () => {
    f.steering.append({ steerId: "cancel", text: "Do not write." });
    return { text: "Stale body", meta: {} };
  });
  await expect(f.file()).resolves.toMatchObject({ status: "failed" });
  expect(f.invoke).toHaveBeenCalledTimes(2);
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("a provider disconnection retries only the pending answer with the same lookup", async () => {
  const f = await fixture();
  f.invoke.mockImplementationOnce(async ({ messages }) => writerFrame(messages, { action: "search_result_text", query: "title=red" }));
  f.invoke.mockRejectedValueOnce(new ModelGatewayInvocationError("stream", "provider stream ended", {
    cause: new ProviderStreamDisconnectionError(),
  }));
  f.invoke.mockResolvedValueOnce({ text: "Recovered.", meta: {} });
  await expect(f.file()).resolves.toEqual({ status: "authored", body: "Recovered." });
  expect(f.invoke).toHaveBeenCalledTimes(3);
  const last = f.invoke.mock.calls[2]![0].messages;
  expect(last).toEqual(f.invoke.mock.calls[1]![0].messages);
  expect(JSON.stringify(last).split(row)).toHaveLength(2);
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("a measured overflow drops older replies before displacing the current answer or file source", async () => {
  const f = await fixture();
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => {
    const both = JSON.stringify(input.messages).includes(row) && JSON.stringify(input.messages).includes(other);
    return { ...(await count(input))!, inputTokens: both ? 50_000 : 1200 };
  });
  for (const query of ["title=red", "title=blue"]) {
    f.invoke.mockImplementationOnce(async ({ messages }) => writerFrame(messages, { action: "search_result_text", query }));
  }
  f.invoke.mockResolvedValueOnce({ text: "Result.", meta: {} });
  await expect(f.file()).resolves.toEqual({ status: "authored", body: "Result." });
  const last = f.invoke.mock.calls[2]![0].messages as ChatMessage[];
  expect(JSON.stringify(last)).not.toContain(row);
  expect(JSON.stringify(last)).toContain(other);
  expect(last.at(-1)?.content).toContain("EXACT_TARGET");
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("an unfit lookup hands off before writing while an ordinary oversized input keeps its budget error", async () => {
  const f = await fixture();
  const count = f.countInputTokens.getMockImplementation()!;
  f.countInputTokens.mockImplementation(async input => ({
    ...(await count(input))!, inputTokens: JSON.stringify(input.messages).includes(row) ? 50_000 : 1200,
  }));
  f.invoke.mockImplementationOnce(async ({ messages }) => writerFrame(messages, { action: "search_result_text", query: "title=red" }));
  await expect(f.file()).rejects.toMatchObject({ code: "payload_author_evidence_required" });
  expect(f.invoke).toHaveBeenCalledOnce();
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});

test("distinct lookups are bounded per author even if each search is different", async () => {
  const f = await fixture();
  let count = 0;
  f.invoke.mockImplementation(async ({ messages }) => writerFrame(messages, { action: "search_result_text", query: String(++count) }));
  await expect(f.file()).rejects.toMatchObject({ code: "payload_author_evidence_required" });
  expect(f.invoke).toHaveBeenCalledTimes(7);
  expect(captureRequestContextCompaction(f.store)).toEqual(f.snapshot);
});
