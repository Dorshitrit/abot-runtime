import { expect, test } from "vitest";
import { ModelGatewayInvocationError } from "../../model-gateway/client/invocation-error.js";
import { ProviderContextOverflowError } from "../../model-gateway/protocol/provider-context-overflow.js";
import type { ChatMessage } from "../../model-gateway/types.js";
import { buildCheckpointMessage } from "../context/semantic-compaction/checkpoint-message.js";
import { createConsumerCheckpointBudgetMeasurement } from "../context/semantic-compaction/consumer-checkpoint-budget.js";
import type { SemanticCompactionCheckpoint } from "../context/semantic-compaction/contracts.js";
import { normalizeCapabilityAdapterResult, type RegisteredToolCapabilityResult } from "../orchestration/capability-adapters/result.js";
import { buildExecutionCapabilityResultSource } from "../steps/execution-agent/capability-result-context.js";
import { createExecutionOperationInputProjection } from "../steps/execution-agent/operation-input-reference-projection.js";
import { createRequestedSourceExcerpts } from "../steps/execution-agent/requested-source-excerpts.js";
import { projectExecutionHistoryObservation } from "../steps/execution-agent/history-observation.js";
import { createAdmissionController, createAdmissionFixture } from "./support/compaction-admission-fixture.js";
import { createControlsEvidenceFixture } from "./support/execution-controls-evidence-fixture.js";
import { compactContinuation } from "./support/semantic-compaction-contract-fixture.js";

function registered(value: string, media = false, issuesReference = true): RegisteredToolCapabilityResult {
  return { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
    result: { tool: "reader", ok: true, content: "Observed result.", producedNewInformation: true, data: { ticket: value },
      ...(media ? { media: [{ kind: "tool_image_v1" as const, mimeType: "image/png" as const,
        id: "image-11111111-1111-1111-1111-111111111111", size: 64, width: 1, height: 1, sha256: "1".repeat(64) }] } : {}) },
    ...(issuesReference ? { operationInputReferences: [{ kind: "operation_input" as const, consumerOperationId: "consumer", inputParam: "ticket", value }] } : {}) };
}

async function origins(count: number, withMedia = false, issuedCount = count) {
  const f = await createControlsEvidenceFixture();
  await f.addResult("original observations");
  const base = f.ledger.current();
  const first = base.state.capabilityExecutions[0]!;
  const executions = Array.from({ length: count }, (_, i) => ({
    ...first, executionId: "issued-" + i, exactResult: registered("  token-" + i + "  ", withMedia, i < issuedCount),
    controlsJson: JSON.stringify({ path: "source.txt", start: i, query: "large".repeat(2500) }),
  }));
  const head = { ...base, state: { ...base.state, capabilityExecutions: executions } };
  const sources = executions.map(execution => buildExecutionCapabilityResultSource(head, execution));
  const projection = createExecutionOperationInputProjection(head, first.callId, executions, sources)!;
  const carrier: ChatMessage = { role: "user", content: "verified checkpoint" };
  const checkpoint: SemanticCompactionCheckpoint = {
    kind: "runtime_semantic_compaction_checkpoint_v2", requestId: head.state.requestId, callId: first.callId,
    roleId: "supervisor", scopeId: "fixture", contextLane: "role_continuation", allowedConsumers: ["execution.decision"],
    sourceRevision: head.revision, objectiveFingerprint: "objective", currentRequestFingerprint: "request",
    sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: "Recorded." })),
    continuation: compactContinuation(),
  };
  return { f, head, carrier, projection, checkpoint, executions };
}

function capsule(messages: readonly ChatMessage[]) {
  const message = messages.find(message => message.content.includes('"kind":"runtime_operation_input_references_v1"'));
  return message ? JSON.parse(message.content) as {
    omittedOriginCount?: number;
    operationInputReferences: { executionId: string; controls: Record<string, unknown>; partialControls?: boolean; references: { value: string }[] }[];
  } : undefined;
}

test("quotes complete requested fields only from covered, permitted result text within the counted row budget", async () => {
  const { head, executions, checkpoint, carrier } = await origins(2);
  const content = "Build Number: 12B\nPrivate field: abc\nRelease Channel: " + "x".repeat(1200);
  const updated = executions.map(row => ({ ...row, exactResult: { ...row.exactResult, result: { ...row.exactResult.result, content } } }));
  const sources = updated.map(row => buildExecutionCapabilityResultSource(head, row));
  const select = createRequestedSourceExcerpts("Check release channel and BUILD NUMBER", checkpoint.scopeId, updated, sources, { tokens: 25 });
  const bound = { ...checkpoint, sourceDigests: sources.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint, digest: "Done" })) };
  const projection = createExecutionOperationInputProjection(head, checkpoint.callId, updated, sources, undefined, select)!;
  projection.bindProviderCheckpoint(carrier, bound);
  const plan = projection.projectOptionalProviderContext([carrier])!;
  expect(plan.rowCount).toBe(4);
  expect(plan.render(2)).toHaveLength(2);
  expect(JSON.parse(plan.render(3)[2]!.content).excerpts).toEqual([{ sourceRef: sources[0]!.sourceRef, text: "Build Number: 12B" }]);
  expect(select({ ...bound, scopeId: "old" }, new Set())).toEqual([]);
  expect(select({ ...bound, sourceDigests: [{ ...bound.sourceDigests[0]!, sourceFingerprint: "stale" }, bound.sourceDigests[1]!] },
    new Set([updated[1]!.executionId]))).toEqual([]);
});

test.each([192, 3, 0])("serves exactly the measured complete origin rows from a 192-result request (fit=%i)", async retained => {
  const { projection, carrier, checkpoint } = await origins(192);
  projection.bindProviderCheckpoint(carrier, checkpoint);
  const h = createAdmissionFixture({ modelStep: "execution.decision" });
  const original = h.countInputTokens.getMockImplementation()!;
  h.countInputTokens.mockImplementation(async input => {
    const measured = await original(input);
    const n = capsule(input.messages as ChatMessage[])?.operationInputReferences.length ?? 0;
    return { ...measured!, inputTokens: 26_704 - retained * 50 + n * 50 };
  });
  await expect(h.invoker.invoke({
    modelStep: "execution.decision", messages: [carrier], timeoutReason: "issued_input_timeout",
    contextCompaction: { ...createAdmissionController([]), projectOptionalProviderContext: projection.projectOptionalProviderContext },
    accept: text => text,
  })).resolves.toBe("ok");
  const counted = h.countInputTokens.mock.calls.map(([input]) => input.messages as ChatMessage[]);
  expect(capsule(counted[0]!)?.operationInputReferences).toHaveLength(192);
  const sent = h.invoke.mock.calls[0]![0].messages as ChatMessage[];
  expect(counted).toContainEqual(sent);
  expect(h.countInputTokens.mock.calls.length).toBeLessThanOrEqual(10);
  if (retained === 192) expect(counted).toHaveLength(1);
  if (retained === 3) expect(capsule(counted.at(-1)!)?.operationInputReferences.length).toBeGreaterThan(retained);
  if (!retained) { expect(sent).toEqual([carrier]); return; }
  const receipt = capsule(sent)!;
  expect(receipt.operationInputReferences).toHaveLength(retained);
  expect(receipt.operationInputReferences[0]!.executionId).toBe("issued-" + (192 - retained));
  expect(receipt.operationInputReferences.at(-1)).toMatchObject({
    controls: { path: "source.txt", start: 191 }, partialControls: true, references: [{ value: "  token-191  " }],
  });
  expect(JSON.stringify(receipt)).not.toContain("large");
});

test("at 26,674 of 26,704 tokens the exact operation inputs take priority over verbose recoverable digests", async () => {
  const { projection, checkpoint } = await origins(15, false, 10);
  const lengths = [87, 66, 135, 900, 926, 926, 846, 102, 100, 103, 104, 102, 115, 149, 194];
  const accounted = { ...checkpoint, continuation: compactContinuation({ findings: ["Kept evidence. ".repeat(185)] }),
    sourceDigests: checkpoint.sourceDigests.map((row, i) => ({
      ...row, digest: ("Observed details from the complete input. ".repeat(40)).slice(0, lengths[i]),
    })) };
  const carrier = buildCheckpointMessage(accounted);
  projection.bindProviderCheckpoint(carrier, accounted);
  const full = JSON.parse(carrier.content);
  const h = createAdmissionFixture({ modelStep: "execution.decision" });
  const original = h.countInputTokens.getMockImplementation()!;
  const size = (rows: { digest: string }[]) => rows.reduce((sum, row) => sum + row.digest.length, 0);
  h.countInputTokens.mockImplementation(async input => {
    const measured = await original(input);
    const messages = input.messages as readonly ChatMessage[];
    const digestBytesRemoved = size(accounted.sourceDigests) - size(JSON.parse(messages[0]!.content).coveredSources);
    const refs = capsule(messages)?.operationInputReferences.length ?? 0;
    return { ...measured!, inputTokens: 26_674 - Math.floor(digestBytesRemoved / 4) + 75 * refs };
  });
  await expect(h.invoker.invoke({
    modelStep: "execution.decision", messages: [carrier], timeoutReason: "operation_input_pressure",
    contextCompaction: { ...createAdmissionController([]), projectOptionalProviderContext: projection.projectOptionalProviderContext },
    accept: text => text,
  })).resolves.toBe("ok");
  const sent = h.invoke.mock.calls[0]![0].messages as ChatMessage[];
  expect(capsule(sent)?.operationInputReferences.map(row => row.executionId)).toEqual(
    Array.from({ length: 10 }, (_, i) => "issued-" + i));
  const visible = JSON.parse(sent[0]!.content);
  expect(visible.continuation).toEqual(full.continuation);
  expect(visible.scopeId).toBe(full.scopeId);
  expect(visible.coveredSources.map(({ sourceRef, sourceFingerprint }: { sourceRef: string; sourceFingerprint: string }) =>
    ({ sourceRef, sourceFingerprint }))).toEqual(accounted.sourceDigests.map(({ sourceRef, sourceFingerprint }) => ({ sourceRef, sourceFingerprint })));
  expect(visible.coveredSources[4].digest).toMatch(/ \[…\]$/u);
  expect(JSON.parse(carrier.content)).toEqual(full);
  const counted = h.countInputTokens.mock.calls.map(([input]) => input.messages as ChatMessage[]);
  expect(counted).toContainEqual(sent);
  expect(counted.every(messages => capsule(messages)?.operationInputReferences.length === 10)).toBe(true);

  let fixed: readonly ChatMessage[] = [];
  const assessBudget = createConsumerCheckpointBudgetMeasurement(async messages => {
    fixed = messages;
    return { fixedInputTokens: 1000, targetInputTokens: 25_000, availableInputTokens: 26_704 };
  }, (candidate, capture) => {
    const message = buildCheckpointMessage(candidate);
    projection.bindProviderCheckpoint(message, candidate);
    capture(message);
    return [message];
  }, messages => {
    const plan = projection.projectOptionalProviderContext(messages)!;
    return plan.render(plan.rowCount);
  });
  await assessBudget!(accounted);
  expect(fixed.some(message => message.content.includes('"kind":"runtime_semantic_compaction_checkpoint_v2"'))).toBe(false);
  expect(capsule(fixed)?.operationInputReferences).toHaveLength(10);
});

test("an estimator fallback cannot authorize omitting the issued rows from an oversized counted input", async () => {
  const { projection, carrier, checkpoint } = await origins(2);
  projection.bindProviderCheckpoint(carrier, checkpoint);
  const h = createAdmissionFixture({ modelStep: "execution.decision", counts: [30_000] });
  const original = h.countInputTokens.getMockImplementation()!;
  h.countInputTokens.mockImplementationOnce(original).mockResolvedValueOnce(undefined);
  await expect(h.invoker.invoke({
    modelStep: "execution.decision", messages: [carrier], timeoutReason: "issued_input_timeout",
    contextCompaction: { ...createAdmissionController([]), projectOptionalProviderContext: projection.projectOptionalProviderContext },
    accept: text => text,
  })).rejects.toThrow("context_compaction_projection_not_reduced");
  expect(h.invoke).not.toHaveBeenCalled();
});

test("a single provider overflow retries the exact checkpoint with only the fitting recent origin", async () => {
  const { projection, carrier, checkpoint } = await origins(6);
  projection.bindProviderCheckpoint(carrier, checkpoint);
  const h = createAdmissionFixture({ modelStep: "execution.decision" });
  const original = h.countInputTokens.getMockImplementation()!;
  h.countInputTokens.mockImplementation(async input => {
    const measured = await original(input);
    const rows = capsule(input.messages as ChatMessage[])?.operationInputReferences.length ?? 0;
    return { ...measured!, inputTokens: 7_000 + 500 * rows };
  });
  h.invoke.mockRejectedValueOnce(new ModelGatewayInvocationError("http", "test window rejection", {
    cause: new ProviderContextOverflowError(),
  }));
  await expect(h.invoker.invoke({
    modelStep: "execution.decision", messages: [carrier], timeoutReason: "issued_input_timeout",
    contextCompaction: { ...createAdmissionController([]), projectOptionalProviderContext: projection.projectOptionalProviderContext },
    accept: text => text,
  })).resolves.toBe("ok");
  const sent = h.invoke.mock.calls.map(([input]) => input.messages as ChatMessage[]);
  expect(sent).toHaveLength(2);
  expect(capsule(sent[0]!)?.operationInputReferences).toHaveLength(6);
  expect(capsule(sent[1]!)?.operationInputReferences.map(row => row.executionId)).toEqual(["issued-5"]);
  expect(sent[1]![0]).toBe(carrier);
  expect(h.countInputTokens.mock.calls.map(([input]) => input.messages)).toContainEqual(sent[1]);
});

test("issued inputs require the owner's checkpoint, the matching digest, and an omitted native result", async () => {
  const { projection, carrier, checkpoint } = await origins(2);
  projection.bindProviderCheckpoint(carrier, { ...checkpoint, requestId: "other" });
  expect(projection.projectOptionalProviderContext([carrier])).toBeUndefined();
  projection.bindProviderCheckpoint(carrier, { ...checkpoint, sourceDigests: [
    { ...checkpoint.sourceDigests[0]!, sourceFingerprint: "unrelated" }, checkpoint.sourceDigests[1]!,
  ] });
  expect(projection.projectOptionalProviderContext([{ ...carrier }])).toBeUndefined();
  const visible: ChatMessage = { role: "tool", toolName: "runtime_capability", toolCallId: "issued-1", content: "raw" };
  expect(projection.projectOptionalProviderContext([carrier, visible])).toBeUndefined();
  expect(capsule(projection.projectOptionalProviderContext([carrier])!.render(1))!.operationInputReferences[0]!.executionId).toBe("issued-1");
});

test("an unknown checkpoint presentation cannot authorize shortening or block the original view", async () => {
  const { projection, checkpoint } = await origins(1);
  const extended = { ...checkpoint, sourceDigests: checkpoint.sourceDigests.map(row => ({
    ...row, digest: "A long recoverable account with verified meaningful evidence. ".repeat(10),
  })) };
  for (const content of ["unknown presentation", "null", JSON.stringify({ coveredSources: [{}] })]) {
    const carrier: ChatMessage = { role: "user", content };
    projection.bindProviderCheckpoint(carrier, extended);
    const plan = projection.projectOptionalProviderContext([carrier])!;
    expect(plan.maximumEvidenceCharacters).toBeUndefined();
    expect(plan.render(1, 0)[0]).toBe(carrier);
  }
});

test.each([false, true])("history retains original plugin data and removes operation input authority (media=%s)", async media => {
  const { f, head, executions } = await origins(1, media);
  const call = head.state.calls.find(call => call.callId === head.state.rootCallId)!;
  const content = projectExecutionHistoryObservation(f.request, head, call)!.observationContent;
  const saved = JSON.parse(content).results[0].adapterResult;
  expect(saved.operationInputReferences).toBeUndefined();
  expect(saved.result.media).toBeUndefined();
  expect(saved.result.data.ticket).toBe("  token-0  ");
  expect(executions[0]!.exactResult.operationInputReferences![0]!.value).toBe("  token-0  ");
});

test("canonical capture freezes exact issued values and rejects malformed, repeated or failed bindings", () => {
  const result = registered(" leading and trailing ");
  const normalized = normalizeCapabilityAdapterResult(result);
  expect(normalized).toEqual({ ok: true, value: result });
  if (!normalized.ok || normalized.value.kind !== result.kind) throw new Error("registered_envelope_expected");
  expect(Object.isFrozen(normalized.value.operationInputReferences)).toBe(true);
  expect(Object.isFrozen(normalized.value.operationInputReferences![0])).toBe(true);
  const entry = result.operationInputReferences![0]!;
  for (const changes of [
    { operationInputReferences: [] }, { operationInputReferences: [entry, entry] },
    { operationInputReferences: [{ ...entry, extra: "field" }] },
    { operationInputReferences: [{ ...entry, value: "x".repeat(257) }] },
    { operationInputReferences: [{ ...entry, consumerOperationId: "Invalid" }] },
    { result: { ...result.result, ok: false } },
  ]) expect(normalizeCapabilityAdapterResult({ ...result, ...changes }).ok).toBe(false);
});
