import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { resolveModelInvocation } from "../../model-gateway/invocation-policy.js";
import type { ModelGatewayClient } from "../ports.js";
import type { RequestToolResult } from "../context/request-tool-results.js";
import { createCapabilityResultCompactionSource } from "../context/capability-result-compaction-source.js";
import { projectCompactionSourceInput } from "../context/compaction-source-input.js";
import { bindRequestToolResultsMessage, projectBoundExecutionPreviews } from "../context/request-tool-results-message-binding.js";
import { createSemanticCompactionSha256Fingerprint as hash, type SemanticCompactionSource } from "../context/semantic-compaction/contracts.js";
import type { SemanticCompactionGenerationParams } from "../context/semantic-compaction/generation-contracts.js";
import { createRequestContextCompactionStore } from "../context/semantic-compaction/store.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { generateSuperCompactionCandidate } from "../context/super-compaction/run.js";
import { projectSuperCompactionConfiguration } from "../context/super-compaction/configuration.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { createCompactionRequest } from "./support/compaction-chunking-request-fixture.js";
import { deriveTestRequestExecutionScope } from "./support/request-execution-scope.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

const output = "  EXACT_OBSERVED_OUTPUT עברית🙂\n";

test("controls and compaction show one write snapshot without modifying the bound source", () => {
  const snapshot = "prefix\r\n" + output + "suffix";
  const row = receipt("Saved.", undefined, "1 change");
  const adapter = row.adapterResult!;
  if (adapter.kind !== "registered_tool_execution_result_v1") throw new Error("expected registered receipt");
  const data = { eventMeta: { outputPreview: output, byteCount: 48 } };
  const original = { ...row, adapterResult: { ...adapter, result: { ...adapter.result, change: { content: snapshot }, data } } };
  const view = { sourceRevision: 3, results: [original] };
  const message = bindRequestToolResultsMessage(view, JSON.stringify(view));
  const projected = projectBoundExecutionPreviews(message);
  const displayed = JSON.parse(projected.content).results[0];
  expect(displayed.content).toBeUndefined();
  expect(displayed.adapterResult.result.change).toEqual({ content: snapshot });
  expect(displayed.adapterResult.result.data).toEqual({ eventMeta: { byteCount: 48 } });
  expect(projectBoundExecutionPreviews(projected)).toBe(projected);
  for (const kind of ["canonical", "payload"] as const) {
    const source = receiptSource(original, kind);
    const visible = projectCompactionSourceInput(source);
    expect(JSON.parse(visible.content)).toEqual(displayed);
    expect(visible.sourceFingerprint).toBe(hash(visible.content));
    expect(JSON.parse(source.content)).toEqual(original);
  }
  const supervision = supervisionSource(original).source;
  expect(readSupervision(projectCompactionSourceInput(supervision)).entries[0].evidence.adapterResult)
    .toEqual(displayed.adapterResult);
  expect(JSON.parse(message.content).results[0]).toEqual(original);
  expect(original.adapterResult.result.data.eventMeta.outputPreview).toBe(output);
});

test.each(["canonical", "payload"] as const)("%s uses only the producer body and independent evidence", (kind) => {
  for (const summary of [undefined, output.trim(), output + " ", output.replace("OBSERVED", "observed"), "Independent observation summary."]) {
    const original = receipt(summary, "Independent supplementary evidence.");
    const source = receiptSource(original, kind);
    expect(projectCompactionSourceInput(source)).toBe(source);
    const view = JSON.parse(source.content);
    expect(view).toEqual(original);
    expect(view).not.toHaveProperty("summary");
    expect(view).not.toHaveProperty("content");
    expect(view.assessment).toEqual({ content: "Independent supplementary evidence." });
    expect(view.adapterResult.result.content).toBe(output);
    expect(view.adapterResult.result.summary).toBe(summary);
    expect(source.sourceFingerprint).toBe(hash(source.content));
  }
});

test.each(["embedded_exact_result", "embedded_cross_call_exact_result"])(
  "%s keeps independent runtime evidence beside the producer result",
  (kind) => {
    const f = supervisionSource(receipt("Read complete.", "Supplementary supervision evidence."), kind);
    const view = readSupervision(projectCompactionSourceInput(f.source));
    expect(view).toEqual(f.record);
    expect(view.entries[0].evidence.adapterResult.result.content).toBe(output);
    expect(view.entries[0].evidence.receipt.assessment.content).toBe("Supplementary supervision evidence.");
    expect(f.source).toEqual(sourceForRecord(f.record));
  },
);

test("generic, unknown and tampered source shapes do not authorize event preview removal", () => {
  const original = receipt(undefined, undefined, output, output);
  const generic: RequestToolResult = { ...original, adapterResult: {
    kind: "generic_capability_result_v1", authority: "capability_adapter", status: "executed", ok: true,
    payload: { content: output, data: { eventMeta: { outputPreview: output } } },
  } };
  const cases = [
    receiptSource(generic, "canonical"),
    receiptSource(generic, "payload"),
    sourceWith(JSON.stringify({ ...original, unknownField: true })),
    sourceWith(JSON.stringify({ ...original, adapterResult: { ...original.adapterResult, authority: "user" } })),
    sourceWith(JSON.stringify(original), "other-execution"),
    sourceWith(JSON.stringify(original), "payload-result:other-execution"),
    sourceWith(JSON.stringify({ userDocument: original })),
  ];
  for (const source of cases) expect(projectCompactionSourceInput(source)).toBe(source);
  const source = receiptSource(original, "canonical");
  expect(projectCompactionSourceInput(source)).not.toBe(source);
  expect(() => projectCompactionSourceInput({ ...source, content: source.content + " " }))
    .toThrow("context_compaction_source_content_mismatch");
});

test("generation counts and sends the same single-copy body while checkpoints retain original source fingerprints", async () => {
  const largeOutput = "OBSERVED_SOURCE_עברית🙂; verification pending.\n".repeat(100);
  const original = receipt(undefined, "Distinct supplementary detail.", largeOutput, largeOutput.slice(0, 80));
  const source = receiptSource(original, "canonical");
  const store = createRequestContextCompactionStore();
  store.registerSources([source]);
  const saved = captureRequestContextCompaction(store);
  const restored = restoreRequestContextCompaction(JSON.parse(JSON.stringify(saved)));
  const projected = projectCompactionSourceInput(source);
  const counted = new Set<string>();
  const sent: Array<{ step: string; sourceFingerprint: string; content: string }> = [];
  const countInputTokens = vi.fn<NonNullable<ModelGatewayClient["countInputTokens"]>>(async (input) => {
    counted.add(JSON.stringify([input.modelStep, input.messages]));
    const invocation = resolveModelInvocation(input);
    return { inputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(input.messages), "utf8") / 4),
      profileId: invocation.profile.id, provider: invocation.profile.provider, model: invocation.model,
      contextWindowTokens: invocation.profile.contextWindowTokens, source: "provider_input_token_count" };
  });
  const invoke = vi.fn<ModelGatewayClient["invoke"]>(async (input) => {
    expect(counted.has(JSON.stringify([input.modelStep, input.messages]))).toBe(true);
    const user = (input.messages as readonly ChatMessage[]).find(({ role }) => role === "user")!;
    const slice = JSON.parse(user.content).sourceSlice;
    sent.push({ step: input.modelStep!, sourceFingerprint: slice.sourceFingerprint, content: slice.content });
    return { text: JSON.stringify({ digest: "Observed source preserved.", continuation: "Verification remains pending." }), meta: {} };
  });
  const originalRequest = createCompactionRequest({ requestId: "summary-input-copy", prompt: "Preserve the observed source.", invoke, store: restored });
  const request = deriveTestRequestExecutionScope(originalRequest, {
    ...projectSuperCompactionConfiguration(originalRequest, originalRequest.executionPolicy.authority),
    modelGatewayClient: { ...originalRequest.modelGatewayClient, countInputTokens },
  });
  const params: SemanticCompactionGenerationParams = { request, scopeId: "worker:summary-input", sourceRevision: 1,
    preservationObjective: request.prompt, consumer: "worker.result", sources: [source],
    binding: { requestId: request.requestId, currentRequestFingerprint: hash(request.prompt), roleId: "worker", callId: "worker-1",
      objectiveFingerprint: hash(request.prompt), contextLane: "role_continuation", allowedConsumers: ["worker.result"] },
  };
  const candidate = await generateSuperCompactionCandidate(params);
  expect(sent.map(({ step }) => step)).toEqual(["super.compact.whole_source"]);
  expect(sent.every(({ content, sourceFingerprint }) => content === projected.content && sourceFingerprint === projected.sourceFingerprint)).toBe(true);
  const view = JSON.parse(sent[0]!.content);
  expect(view).not.toHaveProperty("summary");
  expect(view.assessment).toEqual({ content: "Distinct supplementary detail." });
  expect(view.adapterResult.result.data.eventMeta).not.toHaveProperty("outputPreview");
  expect(view.adapterResult.result.content).toBe(largeOutput);
  expect(candidate.sourceDigests[0]).toMatchObject({ sourceRef: source.sourceRef, sourceFingerprint: source.sourceFingerprint });
  expect(captureRequestContextCompaction(restored)).toEqual(saved);
  restored.commit(candidate);
  const roundTrip = restoreRequestContextCompaction(captureRequestContextCompaction(restored));
  expect(roundTrip.materializeSource(source.sourceRef, source.sourceFingerprint)).toEqual(source);
  expect(roundTrip.materializeSource(projected.sourceRef, projected.sourceFingerprint)).toBeUndefined();
  expect(roundTrip.get(params.scopeId)).toEqual(candidate);
});

function receipt(
  summary?: string, assessment?: string, content = output, outputPreview?: string,
): Extract<RequestToolResult, { adapterResult: unknown }> {
  return { executionId: "execution-1", callId: "worker-1", invocationAttempt: 1,
    capabilityId: "read", declaredEffect: "observation", outcome: "succeeded", observedEffect: "observation",
    ...(assessment ? { assessment: { content: assessment } } : {}),
    references: [{ kind: "tool_target", target: "input.txt" }],
    adapterResult: { kind: "registered_tool_execution_result_v1", authority: "registered_plugin", status: "executed",
      result: { tool: "read", ok: true, producedNewInformation: true, content, ...(summary ? { summary } : {}),
        data: { source: "keep", ...(outputPreview ? { eventMeta: { outputPreview } } : {}) } } },
  };
}

function receiptSource(value: RequestToolResult, kind: "canonical" | "payload"): SemanticCompactionSource {
  if (kind === "canonical") return createCapabilityResultCompactionSource(value);
  return sourceWith(JSON.stringify(value), `payload-result:${value.executionId}`);
}

function sourceWith(content: string, sourceRef = "execution-1"): SemanticCompactionSource {
  return { sourceRef, content, sourceFingerprint: hash(content) };
}

function supervisionSource(value: RequestToolResult, kind = "embedded_exact_result") {
  const { adapterResult, ...receipt } = value;
  const record = { kind: "runtime_operation_supervision_evidence_v1", authority: "canonical_role_call_ledger",
    sourceRevision: 3, binding: { callId: "worker-2", invocationAttempt: 2 }, entries: [{
      originExecutionId: value.executionId, notice: { purpose: "Preserve supervision notice." },
      evidence: { kind, receipt, adapterResult, acceptedAction: { intent: "Read the selected source." } },
    }] };
  return { record, source: sourceForRecord(record) };
}

function sourceForRecord(record: unknown): SemanticCompactionSource {
  const message = { role: "user", content: JSON.stringify(record) };
  return sourceWith(JSON.stringify(message), `operation-supervision-evidence:${hash(message.content).slice(7)}`);
}

function readSupervision(source: SemanticCompactionSource) {
  return JSON.parse(JSON.parse(source.content).content);
}
