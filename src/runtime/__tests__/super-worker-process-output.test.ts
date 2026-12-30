import { afterEach, beforeEach, expect, test } from "vitest";
import type { ChatMessage } from "../../model-gateway/types.js";
import { buildCompactedRequestToolResultsMessage, buildRequestToolResultsMessage } from "../context/request-tool-results.js";
import { bindRequestToolResultsMessage, readBoundRequestToolResultsView } from "../context/request-tool-results-message-binding.js";
import { captureRequestContextCompaction, restoreRequestContextCompaction } from "../context/semantic-compaction/snapshot.js";
import { createPolicyModelStepCompactionController } from "../context/super-compaction/routing.js";
import { readSuperWorkerCompactionSidecar } from "../context/super-worker-compaction-sidecar.js";
import { configureDebugLogger, resetDebugLoggerConfig } from "../observability/debug-logger.js";
import { processOutputReceipt } from "../orchestration/capability-adapters/process-output-receipt.js";
import { resolveRequestExecutionPolicy } from "../request/role-executor-composition.js";
import { runWorkerDecision } from "../steps/worker-decision/run.js";
import { restoreCheckpointReceipts } from "../orchestration/role-calls/checkpoint-fingerprints.js";
import { createCapabilityResultCompactionSource, projectCanonicalCapabilityResultCompactionSources } from "../context/capability-result-compaction-source.js";
import { createDependencyResultSource } from "../context/semantic-compaction/super-dependency-result-source.js";
import { createSuperResultHandoffProjection } from "../context/super-result-handoff-projection.js";
import { projectPreviousProcessOutput } from "../context/super-worker-process-output.js";
import { WORKER_COMPACTED_OUTPUT_GUIDANCE } from "../context/super-worker-decision-evidence.js";
import { workerReportCheckpointDigestFixture } from "./support/worker-report-checkpoint-digests-fixture.js";
import { readInvalidOutputCapsules } from "./support/invalid-output-request.js";
import { createWorkerHandoffFixture } from "./support/worker-handoff-compaction-fixture.js";

beforeEach(() => configureDebugLogger({ enabled: false }));
afterEach(resetDebugLoggerConfig);

function bounds(text: string, omittedChars = 0) {
  return {
    originalChars: text.length + omittedChars, returnedChars: text.length,
    truncated: omittedChars > 0, omittedChars,
  };
}

function processResult(stdout: string, stderr = "", omitted = 0) {
  return {
    tool: "process", ok: true, exitCode: 0, content: "Process finished.", stdout, stderr,
    data: {
      processStatus: "completed", processId: "private-handle",
      outputBounds: { stdout: bounds(stdout, omitted), stderr: bounds(stderr) },
    },
  };
}

function expectWorkerGuidance(messages: readonly ChatMessage[]) {
  expect(WORKER_COMPACTED_OUTPUT_GUIDANCE).toMatch(/\S/);
  expect(messages[0]?.role).toBe("system");
  expect(messages[0]!.content.split(WORKER_COMPACTED_OUTPUT_GUIDANCE)).toHaveLength(2);
  for (const message of messages.slice(1)) expect(message.content).not.toContain(WORKER_COMPACTED_OUTPUT_GUIDANCE);
}

test.each([false, true])("SUPER measures process facts for the current Worker without changing its stored report (planned: %s)", async throughPlanner => {
  const lateEvidence = processResult("x".repeat(90_373));
  const f = await createWorkerHandoffFixture({ lateEvidence, throughPlanner, pressureStep: "worker.decision" });
  const original = JSON.stringify(f.view.results);
  const decision = await runWorkerDecision(f.request, f.decisionOptions);
  if (decision.action !== "return_result") throw new Error("expected a Worker report");
  const delivered = f.invoke.mock.calls.find(([input]) => input.modelStep === "worker.decision")![0];
  const messages = delivered.messages as readonly ChatMessage[];
  const measured = f.measurements.filter(input => input.modelStep === "worker.decision").at(-1)!;
  expect(measured.messages).toEqual(messages);
  expectWorkerGuidance(messages);
  const kind = "runtime_request_tool_results_v1";
  const packets = readInvalidOutputCapsules(delivered, kind);
  expect(packets).toHaveLength(1);
  const userMessages = messages.filter(message => message.role === "user");
  expect(readInvalidOutputCapsules({ ...delivered, messages: userMessages }, kind)).toEqual(packets);
  const packet = packets[0]!;
  expect(packet.results).toEqual([]);
  expect(packet.resultsScope).toBe("uncompacted_only");
  expect(packet.outputScope).toMatch(/\S/);
  expect(packet.semanticCheckpoint).toMatchObject({ roleId: "worker", callId: f.call.callId });
  const receipts = packet.semanticCheckpoint.coveredResults;
  const result = f.view.results.at(-1)!;
  const { executionId, callId, capabilityId, invocationAttempt } = result;
  const receipt = receipts.find((r: { executionId: string }) => r.executionId === executionId);
  expect(receipt).toMatchObject({
    executionId, callId, capabilityId, invocationAttempt,
    sourceFingerprint: createCapabilityResultCompactionSource(result).sourceFingerprint,
    outcome: "succeeded", processStatus: "completed", exitCode: 0,
    outputReceived: true, outputCharacters: 90_373, outputTruncated: false, presentation: "compacted",
  });
  expect(receipt).not.toHaveProperty("adapterResult");
  expect(JSON.stringify(receipts)).not.toContain("private-handle");
  expect(receipts.filter((r: { presentation?: string }) => r.presentation)).toHaveLength(1);
  const parent = JSON.parse(decision.result).evidence.requestToolResults;
  expect(parent).not.toHaveProperty("resultsScope");
  expect(parent).not.toHaveProperty("outputScope");
  expect(JSON.stringify(parent.semanticCheckpoint.coveredResults)).not.toContain("outputReceived");
  expect(decision.result).not.toContain(WORKER_COMPACTED_OUTPUT_GUIDANCE);
  expect(JSON.stringify(f.view.results)).toEqual(original);
  expect(JSON.stringify(f.store.get(f.checkpoint.scopeId))).not.toContain("outputReceived");
});

test.each([
  { producer: "generic adapter", lateEvidence: true as const },
  { producer: "registered tool", lateEvidence: { tool: "lookup", ok: true, content: "Some records." } },
])("SUPER measures and delivers guidance for compacted $producer results without process metadata", async ({ lateEvidence }) => {
  const f = await createWorkerHandoffFixture({ lateEvidence, pressureStep: "worker.decision" });
  const original = JSON.stringify(f.view.results);
  await runWorkerDecision(f.request, f.decisionOptions);
  const delivered = f.invoke.mock.calls.find(([input]) => input.modelStep === "worker.decision")![0];
  const measured = f.measurements.filter(input => input.modelStep === "worker.decision").at(-1)!;
  expect(measured.messages).toEqual(delivered.messages);
  expectWorkerGuidance(measured.messages);
  const [packet] = readInvalidOutputCapsules(delivered, "runtime_request_tool_results_v1");
  expect(packet!.semanticCheckpoint.coveredResults).toHaveLength(f.view.results.length);
  expect(packet).not.toHaveProperty("outputScope");
  expect(JSON.stringify(f.view.results)).toBe(original);
  expect(JSON.stringify(captureRequestContextCompaction(f.store))).not.toContain(WORKER_COMPACTED_OUTPUT_GUIDANCE);
});

test("only the owning SUPER decision can add output facts to a restored, bound receipt", async () => {
  const f = await createWorkerHandoffFixture({
    lateEvidence: processResult("payload".repeat(4000)), pressureStep: "worker.decision",
  });
  await runWorkerDecision(f.request, f.decisionOptions);
  const snapshot = JSON.stringify(captureRequestContextCompaction(f.store));
  const store = restoreRequestContextCompaction(JSON.parse(snapshot));
  const checkpoint = store.get(f.checkpoint.scopeId)!;
  const packet = buildCompactedRequestToolResultsMessage(f.view, checkpoint, {
    requestId: f.request.requestId, prompt: f.request.prompt, head: f.head, store,
  });
  const system: ChatMessage = { role: "system", content: "Worker instructions" };
  const assignment: ChatMessage = { role: "user", content: f.call.objective! };
  const contract: ChatMessage = { role: "system", content: "Output format" };
  function project(message: ChatMessage, options: {
    consumer?: "worker.decision" | "worker.result" | "capability.controls";
    authority?: typeof f.request.executionPolicy.authority;
    instructions?: ChatMessage;
  } = {}) {
    const { consumer = "worker.decision", authority = f.request.executionPolicy.authority, instructions = system } = options;
    const controller = createPolicyModelStepCompactionController(f.request, {
      consumer, call: f.call, sourceRevision: f.head.revision, scopeId: checkpoint.scopeId,
      allowedConsumers: f.checkpoint.allowedConsumers,
      superWorkerCompaction: readSuperWorkerCompactionSidecar(f.view),
    }, authority);
    const input = [instructions, message, assignment, contract];
    const projected = controller.projectProviderMessages?.(input) ?? input;
    expect(projected.slice(2)).toEqual([assignment, contract]);
    return projected;
  }
  const stored = JSON.parse(packet.content);
  expect(stored).not.toHaveProperty("outputScope");
  expect(stored).not.toHaveProperty("resultsScope");
  const first = project(packet);
  expectWorkerGuidance(first);
  const rendered = first[1]!;
  expect(JSON.parse(rendered.content).semanticCheckpoint.coveredResults.at(-1))
    .toMatchObject({ outputCharacters: 28_000, presentation: "compacted" });
  expect(readBoundRequestToolResultsView(rendered)).toBe(f.view);
  expect(project(rendered, { instructions: first[0]! })).toEqual(first);
  const unchanged = (message: ChatMessage) => [system, message, assignment, contract];
  expect(project(packet, { consumer: "worker.result" })).toEqual(unchanged(packet));
  expect(project(packet, { consumer: "capability.controls" })).toEqual(unchanged(packet));
  const ea = resolveRequestExecutionPolicy("execution-agent-v1").authority;
  expect(project(packet, { authority: ea })).toEqual(unchanged(packet));
  const raw = buildRequestToolResultsMessage(f.view);
  expect(project(raw)).toEqual(unchanged(raw));
  expect(project(raw, { instructions: first[0]! })).toEqual(unchanged(raw));
  expect(project({ ...packet })).toEqual(unchanged(packet));
  const checkpointWith = (coveredResults: unknown[], coveredSources = stored.semanticCheckpoint.coveredSources) =>
    bindRequestToolResultsMessage(f.view, JSON.stringify({
      ...stored, semanticCheckpoint: { ...stored.semanticCheckpoint, coveredResults, coveredSources },
    }));
  const empty = checkpointWith([]);
  expect(project(empty)).toEqual(unchanged(empty));
  const receipts = stored.semanticCheckpoint.coveredResults;
  for (const receipt of [receipts[0], receipts.at(-1)]) {
    const only = project(checkpointWith([receipt]));
    expectWorkerGuidance(only);
    expect(only[0]).toEqual(first[0]);
    const unrelated = checkpointWith([receipt], [{ sourceRef: receipt.executionId, sourceFingerprint: "stale" }]);
    expect(project(unrelated)).toEqual(unchanged(unrelated));
  }
  for (const mismatch of [
    { sourceFingerprint: "other" }, { callId: "other" }, { outcome: "failed" },
    { capabilityId: "other" }, { invocationAttempt: f.call.activationCount + 1 }, { executionId: "other" },
  ]) {
    const stale = checkpointWith([{ ...receipts.at(-1), ...mismatch }]);
    expect(project(stale)).toEqual(unchanged(stale));
    const mixed = checkpointWith([receipts[0], { ...receipts.at(-1), ...mismatch }]);
    expect(project(mixed)).toEqual([first[0], mixed, assignment, contract]);
  }
  expect(JSON.stringify(captureRequestContextCompaction(store))).toBe(snapshot);
});

test("the current observation distinguishes an empty stream from truncation and stderr", () => {
  expect(processOutputReceipt(processResult(""))).toMatchObject({
    outputReceived: false, outputCharacters: 0, outputTruncated: false,
  });
  expect(processOutputReceipt(processResult("", "", 6))).toMatchObject({
    outputReceived: false, outputCharacters: 0, outputTruncated: true,
  });
  expect(processOutputReceipt(processResult("text", "err", 8))).toMatchObject({
    outputReceived: true, outputCharacters: 7, stderrCharacters: 3, outputTruncated: true,
  });
  expect(processOutputReceipt({ ...processResult("", "error"), ok: false, exitCode: 1 }))
    .toMatchObject({ outputCharacters: 5, stderrCharacters: 5, exitCode: 1 });
});

test.each(["running", "queued"])("a %s observation does not imply a completed process", processStatus => {
  const { data, ...result } = processResult("partial");
  const receipt = processOutputReceipt({
    ...result, ok: false, exitCode: undefined, data: { ...data, processStatus },
  });
  expect(receipt).toMatchObject({ processStatus, outputReceived: true, outputCharacters: 7 });
  expect(receipt).not.toHaveProperty("exitCode");
});

test("incomplete or inconsistent process metadata never becomes a mechanical claim", () => {
  const result = processResult("abc");
  expect(processOutputReceipt({ ...result, data: undefined })).toBeUndefined();
  expect(processOutputReceipt({ ...result, data: { processStatus: "settled" } })).toBeUndefined();
  expect(processOutputReceipt({ ...result, data: { ...result.data, processStatus: "arbitrary text" } })).toBeUndefined();
  for (const incorrect of [{ returnedChars: 2 }, { omittedChars: -1 }, { truncated: true }, { originalChars: 2 }]) {
    const outputBounds = { stdout: { ...bounds("abc"), ...incorrect }, stderr: bounds("") };
    expect(processOutputReceipt({ ...result, data: { ...result.data, outputBounds } })).toBeUndefined();
  }
});

test("a single compacted tool result without stream fields guides only its owning Worker", async () => {
  const f = await workerReportCheckpointDigestFixture(undefined, "single", false, undefined, {
    tool: "lookup", ok: true, content: "Some records.",
  });
  expectWorkerGuidance(f.firstInput.messages as readonly ChatMessage[]);
  expect(JSON.stringify(f.secondInput.messages)).not.toContain(WORKER_COMPACTED_OUTPUT_GUIDANCE);
});

test.each([0, 9])("a later Worker sees verified stream limits once, including %i omitted characters", async omitted => {
  const f = await workerReportCheckpointDigestFixture(undefined, "single", false, undefined, processResult("private output", "", omitted));
  expectWorkerGuidance(f.firstInput.messages as readonly ChatMessage[]);
  expect(JSON.stringify(f.secondInput.messages)).not.toContain(WORKER_COMPACTED_OUTPUT_GUIDANCE);
  expect(JSON.stringify(f.supervisorInput.messages)).not.toContain(WORKER_COMPACTED_OUTPUT_GUIDANCE);
  const prior = (f.secondInput.messages as readonly ChatMessage[]).map(m => JSON.parse(m.content.startsWith("{") ? m.content : "{}"))
    .find(packet => packet.source === "previous_worker");
  const checkpoint = prior.semanticCheckpoint;
  expect(checkpoint.coveredResults).toMatchObject([{
    processStatus: "completed", exitCode: 0, outputCharacters: 14, outputReceived: true,
    outputTruncated: omitted > 0, presentation: "compacted",
  }]);
  expect(JSON.stringify(prior).match(/"outputTruncated"/g)).toHaveLength(1);
  expect(JSON.stringify(prior)).not.toMatch(/private output|private-handle|producerObjective|accepted_model_judgment/);
  const stored = JSON.parse(f.firstResult.summary).evidence.requestToolResults.semanticCheckpoint;
  expect(stored.coveredResults[0]).not.toHaveProperty("outputTruncated");

  const head = f.secondHead;
  const call = head.state.calls.at(-1)!;
  const handoff = createSuperResultHandoffProjection(head, call, () => undefined);
  const source = createDependencyResultSource(f.firstResult);
  const projected = handoff.forCompaction([source])(source);
  const report = JSON.parse(JSON.parse(projected.content).summary);
  expect(report.evidence.requestToolResults.semanticCheckpoint.coveredResults[0]).toMatchObject({
    outputTruncated: omitted > 0, outputCharacters: 14,
  });
  expect(source).toEqual(createDependencyResultSource(f.firstResult));
  for (const change of [{ sourceFingerprint: "stale" }, { callId: call.callId }, { outcome: "failed" }, { invocationAttempt: 99 }]) {
    const stale = { ...stored, coveredResults: [{ ...stored.coveredResults[0], ...change }] };
    expect(projectPreviousProcessOutput(stale, head, f.firstResult.producerCallId)).toBe(stale);
  }
  expect(projectPreviousProcessOutput(stored, head, call.callId)).toBe(stored);
});

test("a restored Worker receipt authenticates with storage bytes without exposing legacy fields", async () => {
  const f = await workerReportCheckpointDigestFixture(undefined, "single", false, undefined, processResult("private output"));
  const state = structuredClone(f.secondHead.state);
  for (const item of state.capabilityExecutions) Object.assign(item, { observedEffect: "observation" });
  const head = { ...f.secondHead, state: restoreCheckpointReceipts(state).state };
  const callId = f.firstResult.producerCallId;
  const [original] = projectCanonicalCapabilityResultCompactionSources({ head, callId });
  expect(original!.content).toContain("observedEffect");
  const stored = JSON.parse(f.firstResult.summary).evidence.requestToolResults.semanticCheckpoint;
  const row = { ...stored.coveredResults[0], sourceFingerprint: original!.sourceFingerprint };
  const visible = projectPreviousProcessOutput({ ...stored, coveredResults: [row] }, head, callId);
  expect(visible.coveredResults).toMatchObject([{ outputCharacters: 14, outputTruncated: false }]);
  expect(JSON.stringify(visible)).not.toMatch(/observedEffect|private output|private-handle/);
  expect(projectPreviousProcessOutput(stored, head, callId)).toBe(stored);
});
